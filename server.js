const express = require('express');
const multer = require('multer');
const fs = require('fs/promises');
const fssync = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT || 4174);
const DEFAULT_WCGAMES_ROOT = path.resolve(__dirname, '..', 'wcgames');
const CONFIG_FILE = path.join(__dirname, 'config.local.json');
const UPLOAD_ROOT = path.join(__dirname, 'uploads');
const BACKUP_ROOT = path.join(__dirname, 'backups');
const LOG_LIMIT = 600;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);

for (const dir of [UPLOAD_ROOT, BACKUP_ROOT]) {
  if (!fssync.existsSync(dir)) {
    fssync.mkdirSync(dir, { recursive: true });
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_ROOT),
    filename: (_req, file, cb) => {
      const safeName = file.originalname.replace(/[^\w.\-/\\]/g, '_').replace(/[\\/]/g, '_');
      cb(null, `${Date.now()}-${safeName}`);
    }
  })
});

const state = {
  wcgamesRoot: DEFAULT_WCGAMES_ROOT,
  casinoGamesRoot: path.join(DEFAULT_WCGAMES_ROOT, 'casino-games'),
  propertiesPath: path.join(DEFAULT_WCGAMES_ROOT, 'properties.build.json'),
  propertiesSamplePath: path.join(DEFAULT_WCGAMES_ROOT, 'properties.build.sample.json'),
  runPropertiesPath: path.join(DEFAULT_WCGAMES_ROOT, 'properties.run.json'),
  runPropertiesSamplePath: path.join(DEFAULT_WCGAMES_ROOT, 'properties.run.sample.json'),
  startScriptPath: path.join(DEFAULT_WCGAMES_ROOT, 'start.js'),
  gitAuth: {
    username: '',
    password: ''
  }
};

const uploadedFiles = new Map();
const logBuffer = [];
const logClients = new Set();
let runningStartProcess = null;

app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function normalizeSlashes(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

function isWithinRoot(rootPath, candidatePath) {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep);
}

function pushLog(message) {
  const entry = `[${new Date().toISOString()}] ${message}`;
  logBuffer.push(entry);
  if (logBuffer.length > LOG_LIMIT) {
    logBuffer.splice(0, logBuffer.length - LOG_LIMIT);
  }
  for (const res of logClients) {
    res.write(`data: ${entry}\n\n`);
  }
  console.log(entry);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function summarizeStartFailure(text) {
  const normalized = String(text || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (!normalized.length) {
    return 'start.js skoncil bez detailu';
  }

  const errorLine = normalized.find(line => line.startsWith('Error:'));
  if (errorLine) {
    return errorLine;
  }
  return normalized[normalized.length - 1];
}

async function readJson(primaryPath, samplePath) {
  let sample = {};
  let current = {};

  if (samplePath && fssync.existsSync(samplePath)) {
    sample = JSON.parse(await fs.readFile(samplePath, 'utf8'));
  }
  if (primaryPath && fssync.existsSync(primaryPath)) {
    current = JSON.parse(await fs.readFile(primaryPath, 'utf8'));
  }

  return { ...sample, ...current };
}

async function loadConfigFromDisk() {
  try {
    const saved = JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'));
    state.gitAuth = normalizeGitAuth(saved.gitAuth);
    if (saved.wcgamesRoot) {
      await updateRoots(saved.wcgamesRoot, false);
    }
  } catch {
    // optional local config
  }
}

async function saveConfigToDisk() {
  const config = { wcgamesRoot: state.wcgamesRoot };
  if (hasGitAuth(state.gitAuth)) {
    config.gitAuth = normalizeGitAuth(state.gitAuth);
  }
  await writeJsonAtomic(CONFIG_FILE, config);
}

async function updateRoots(wcgamesRoot, persist = true) {
  if (!wcgamesRoot || !String(wcgamesRoot).trim()) {
    throw new Error('wcgamesRoot chybi');
  }
  const resolvedRoot = path.resolve(wcgamesRoot);
  const stats = await fs.stat(resolvedRoot);
  if (!stats.isDirectory()) {
    throw new Error('wcgamesRoot neni adresar');
  }

  const casinoGamesRoot = path.join(resolvedRoot, 'casino-games');
  const startScriptPath = path.join(resolvedRoot, 'start.js');
  if (!fssync.existsSync(casinoGamesRoot)) {
    throw new Error('V zadanem wcgamesRoot chybi slozka casino-games');
  }
  if (!fssync.existsSync(startScriptPath)) {
    throw new Error('V zadanem wcgamesRoot chybi start.js');
  }

  state.wcgamesRoot = resolvedRoot;
  state.casinoGamesRoot = casinoGamesRoot;
  state.propertiesPath = path.join(resolvedRoot, 'properties.build.json');
  state.propertiesSamplePath = path.join(resolvedRoot, 'properties.build.sample.json');
  state.runPropertiesPath = path.join(resolvedRoot, 'properties.run.json');
  state.runPropertiesSamplePath = path.join(resolvedRoot, 'properties.run.sample.json');
  state.startScriptPath = startScriptPath;

  if (persist) {
    await saveConfigToDisk();
  }
}

function parseBuildList(gameBuildList) {
  return String(gameBuildList || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

async function loadRunConfig() {
  return readJson(state.runPropertiesPath, state.runPropertiesSamplePath);
}

async function loadBuildConfig() {
  return readJson(state.propertiesPath, state.propertiesSamplePath);
}

async function loadWritableBuildConfig() {
  if (!fssync.existsSync(state.propertiesPath)) {
    return {};
  }
  return JSON.parse(await fs.readFile(state.propertiesPath, 'utf8'));
}

async function writeJsonAtomic(filePath, data) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tempPath, JSON.stringify(data, null, 2) + '\n');
  await fs.rename(tempPath, filePath);
}

async function runGitCommand(args, options = {}) {
  const { allowNonZero = false, gitOptions = [] } = options;

  const result = await new Promise((resolve, reject) => {
    const proc = spawn('git', [...gitOptions, ...args], {
      cwd: state.wcgamesRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0'
      }
    });

    let stdout = '';
    let stderr = '';

    proc.on('error', error => {
      if (error.code === 'ENOENT') {
        reject(new Error('git neni dostupny v PATH'));
        return;
      }
      reject(error);
    });
    proc.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });
    proc.on('close', code => {
      resolve({
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });

  if (!allowNonZero && result.code !== 0) {
    throw new Error(result.stderr || result.stdout || `git ${args.join(' ')} selhal (code ${result.code})`);
  }

  return result;
}

function normalizeGitAuth(gitAuth) {
  const username = String(gitAuth?.username || '').trim();
  const password = String(gitAuth?.password || '').trim();
  return { username, password };
}

function hasGitAuth(gitAuth) {
  const normalized = normalizeGitAuth(gitAuth);
  return !!normalized.username && !!normalized.password;
}

function resolveGitAuth(gitAuth) {
  const requestedAuth = normalizeGitAuth(gitAuth);
  if (hasGitAuth(requestedAuth)) {
    return requestedAuth;
  }
  return normalizeGitAuth(state.gitAuth);
}

function getGitAuthOptions(gitAuth, remoteUrl) {
  const effectiveAuth = resolveGitAuth(gitAuth);
  const username = effectiveAuth.username;
  const password = effectiveAuth.password;
  const scopedRemoteUrl = String(remoteUrl || '').trim();
  if (!username || !password || !scopedRemoteUrl) {
    return [];
  }
  if (/[\r\n]/.test(username) || /[\r\n]/.test(password)) {
    throw new Error('Git user nebo token obsahuje neplatny znak noveho radku');
  }

  const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return [
    '-c',
    'credential.helper=',
    '-c',
    `http.${scopedRemoteUrl}.extraHeader=Authorization: Basic ${token}`
  ];
}

function getGitAuthUsername(gitAuth) {
  return resolveGitAuth(gitAuth).username;
}

async function requireGitAuthForInsecureRemote(gitAuth) {
  await ensureGitRepository();
  const originUrl = await ensureGitRemoteUrl();
  const effectiveAuth = resolveGitAuth(gitAuth);
  if (originUrl.toLowerCase().startsWith('http://') && !hasGitAuth(effectiveAuth)) {
    throw new Error('Git origin pouziva HTTP a v appce neni vyplneny Git user + token/heslo. Vypln je u vyberu branche a zkus update znovu.');
  }
  return originUrl;
}

function summarizeGitAuthUsage(gitAuth) {
  const effectiveAuth = resolveGitAuth(gitAuth);
  const username = effectiveAuth.username;
  return hasGitAuth(effectiveAuth)
    ? `Git HTTP auth pouzit pro user ${username}`
    : 'Git HTTP auth nepouzit';
}

function summarizeGitFailure(errorText) {
  return String(errorText || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' | ');
}

function normalizeRemoteUrl(remoteUrl) {
  return String(remoteUrl || '').trim();
}

async function ensureGitRemoteUrl() {
  const currentUrlResult = await runGitCommand(['remote', 'get-url', 'origin'], { allowNonZero: true });
  if (currentUrlResult.code !== 0 || !currentUrlResult.stdout) {
    return '';
  }

  const currentUrl = currentUrlResult.stdout;
  const normalizedUrl = normalizeRemoteUrl(currentUrl);
  if (!normalizedUrl || normalizedUrl === currentUrl) {
    return currentUrl;
  }

  pushLog(`Git origin remote prepnut z ${currentUrl} na ${normalizedUrl}`);
  await runGitCommand(['remote', 'set-url', 'origin', normalizedUrl]);

  const pushUrlResult = await runGitCommand(['remote', 'get-url', '--push', 'origin'], { allowNonZero: true });
  if (pushUrlResult.code === 0 && pushUrlResult.stdout === currentUrl) {
    await runGitCommand(['remote', 'set-url', '--push', 'origin', normalizedUrl]);
  }

  return normalizedUrl;
}

async function ensureGitRepository() {
  const result = await runGitCommand(['rev-parse', '--is-inside-work-tree'], { allowNonZero: true });
  if (result.code !== 0 || result.stdout !== 'true') {
    throw new Error('wcgames root neni git repozitar');
  }
}

async function gitRefExists(refName) {
  const result = await runGitCommand(['show-ref', '--verify', '--quiet', refName], { allowNonZero: true });
  return result.code === 0;
}

async function getGitStatus() {
  await ensureGitRepository();

  const [branchResult, dirtyResult, upstreamResult] = await Promise.all([
    runGitCommand(['rev-parse', '--abbrev-ref', 'HEAD']),
    runGitCommand(['status', '--porcelain']),
    runGitCommand(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowNonZero: true })
  ]);

  let currentBranch = branchResult.stdout || 'HEAD';
  if (currentBranch === 'HEAD') {
    const detachedResult = await runGitCommand(['rev-parse', '--short', 'HEAD']);
    currentBranch = `detached@${detachedResult.stdout}`;
  }

  const dirtyEntries = dirtyResult.stdout
    ? dirtyResult.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    : [];

  return {
    currentBranch,
    upstream: upstreamResult.code === 0 ? upstreamResult.stdout : '',
    dirty: dirtyEntries.length > 0,
    dirtyCount: dirtyEntries.length
  };
}

function normalizeBranchName(refName) {
  const normalized = String(refName || '').trim();
  if (!normalized || normalized === 'origin/HEAD') {
    return '';
  }
  if (normalized.startsWith('origin/')) {
    return normalized.slice('origin/'.length);
  }
  return normalized;
}

async function listGitBranches(query = '') {
  await ensureGitRepository();
  const gitStatus = await getGitStatus();
  const refsResult = await runGitCommand([
    'for-each-ref',
    '--format=%(refname:short)|%(upstream:short)',
    'refs/heads',
    'refs/remotes/origin'
  ]);

  const branchMap = new Map();
  for (const line of refsResult.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const [refName, upstream = ''] = trimmed.split('|');
    const branchName = normalizeBranchName(refName);
    if (!branchName) {
      continue;
    }

    const existing = branchMap.get(branchName) || {
      name: branchName,
      local: false,
      remote: false,
      upstream: '',
      current: branchName === gitStatus.currentBranch
    };

    if (refName.startsWith('origin/')) {
      existing.remote = true;
    } else {
      existing.local = true;
      existing.upstream = upstream;
    }
    existing.current = branchName === gitStatus.currentBranch;
    branchMap.set(branchName, existing);
  }

  const loweredQuery = String(query || '').trim().toLowerCase();
  return Array.from(branchMap.values())
    .filter(branch => !loweredQuery || branch.name.toLowerCase().includes(loweredQuery))
    .sort((left, right) => {
      if (left.current !== right.current) {
        return left.current ? -1 : 1;
      }
      if (left.local !== right.local) {
        return left.local ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
}

async function checkoutAndUpdateBranch(requestedBranch, options = {}) {
  await ensureGitRepository();
  const originUrl = await requireGitAuthForInsecureRemote(options.gitAuth);
  const gitOptions = getGitAuthOptions(options.gitAuth, originUrl);

  const initialGitStatus = await getGitStatus();
  if (initialGitStatus.dirty) {
    throw new Error('wcgames git working tree neni cisty. Commitni nebo stashni zmeny a zkus to znovu.');
  }

  const branchName = String(requestedBranch || '').trim() || initialGitStatus.currentBranch;
  if (!branchName || branchName.startsWith('detached@')) {
    throw new Error('Vyber konkretni branch, aktualne jsi na detached HEAD');
  }

  let gitWarning = '';
  pushLog(summarizeGitAuthUsage(options.gitAuth));
  pushLog(`Git fetch origin --prune pro branch ${branchName}`);
  const fetchResult = await runGitCommand(['fetch', 'origin', '--prune'], { allowNonZero: true, gitOptions });
  if (fetchResult.code !== 0) {
    gitWarning = `Fetch selhal, pouzivam naposledy zname refs: ${summarizeGitFailure(fetchResult.stderr || fetchResult.stdout)}`;
    pushLog(gitWarning);
  }

  const localExists = await gitRefExists(`refs/heads/${branchName}`);
  const remoteExists = await gitRefExists(`refs/remotes/origin/${branchName}`);
  if (!localExists && !remoteExists) {
    throw new Error(`Branch ${branchName} nebyla nalezena lokalne ani na originu`);
  }

  if (initialGitStatus.currentBranch !== branchName) {
    pushLog(`Git checkout ${branchName}`);
    if (localExists) {
      await runGitCommand(['checkout', branchName]);
    } else {
      await runGitCommand(['checkout', '-b', branchName, '--track', `origin/${branchName}`]);
    }
  }

  let gitStatus = await getGitStatus();
  if (!gitStatus.upstream && remoteExists) {
    pushLog(`Git nastavuje upstream origin/${branchName}`);
    await runGitCommand(['branch', '--set-upstream-to', `origin/${branchName}`, branchName]);
    gitStatus = await getGitStatus();
  }

  if (gitStatus.upstream) {
    pushLog(`Git pull --ff-only pro ${branchName}`);
    const pullResult = await runGitCommand(['pull', '--ff-only'], { allowNonZero: true, gitOptions });
    if (pullResult.code !== 0) {
      const pullWarning = `Pull selhal, branch zustala prepnuta bez update: ${summarizeGitFailure(pullResult.stderr || pullResult.stdout)}`;
      gitWarning = gitWarning ? `${gitWarning} || ${pullWarning}` : pullWarning;
      pushLog(pullWarning);
    }
  } else {
    pushLog(`Branch ${branchName} nema upstream, pull preskocen`);
  }

  return {
    ...(await getGitStatus()),
    gitWarning
  };
}

async function revertGitWorktree() {
  await ensureGitRepository();
  pushLog('Git reset --hard HEAD pro revert lokalnich zmen');
  await runGitCommand(['reset', '--hard', 'HEAD']);
  return await getGitStatus();
}

async function clearBuildList(reason = 'branch-switch') {
  const buildConfig = await loadWritableBuildConfig();
  const currentBuildList = parseBuildList(buildConfig.gameBuildList);
  if (!currentBuildList.length) {
    return [];
  }

  buildConfig.gameBuildList = '';
  await writeJsonAtomic(state.propertiesPath, buildConfig);
  pushLog(`properties.build.json vycisteno kvuli ${reason}`);
  return [];
}

async function pruneBuildListToExistingGames(reason = 'startup') {
  const buildConfig = await loadWritableBuildConfig();
  const currentBuildList = parseBuildList(buildConfig.gameBuildList);
  if (!currentBuildList.length) {
    return [];
  }

  const existingGames = new Set(await listGames());
  const nextBuildList = currentBuildList.filter(game => existingGames.has(game));
  const removed = currentBuildList.filter(game => !existingGames.has(game));

  if (!removed.length) {
    return nextBuildList;
  }

  buildConfig.gameBuildList = nextBuildList.join(',');
  await writeJsonAtomic(state.propertiesPath, buildConfig);
  pushLog(`properties.build.json odstranilo neplatne hry kvuli ${reason}: ${removed.join(', ')}`);
  return nextBuildList;
}

async function listGames() {
  const entries = await fs.readdir(state.casinoGamesRoot, { withFileTypes: true });
  const games = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const gfxRoot = path.join(state.casinoGamesRoot, entry.name, 'res', 'gfx');
    if (fssync.existsSync(gfxRoot)) {
      games.push(entry.name);
    }
  }

  return games.sort((a, b) => a.localeCompare(b));
}

async function ensureGameExists(gameName) {
  const safeName = String(gameName || '').trim();
  if (!safeName) {
    throw new Error('game chybi');
  }

  const gameRoot = path.resolve(state.casinoGamesRoot, safeName);
  const expectedRoot = path.resolve(state.casinoGamesRoot) + path.sep;
  if (!(`${gameRoot}${path.sep}`).startsWith(expectedRoot)) {
    throw new Error('Neplatny nazev hry');
  }

  const gfxRoot = path.join(gameRoot, 'res', 'gfx');
  const stats = await fs.stat(gfxRoot);
  if (!stats.isDirectory()) {
    throw new Error('Hra nema res/gfx');
  }

  return { gameRoot, gfxRoot, gameName: safeName };
}

async function listGfxFiles(gameName) {
  const { gfxRoot } = await ensureGameExists(gameName);
  const files = [];
  const queue = [''];

  while (queue.length) {
    const relativeDir = queue.pop();
    const absoluteDir = path.join(gfxRoot, relativeDir);
    const entries = await fs.readdir(absoluteDir, { withFileTypes: true });

    for (const entry of entries) {
      const relPath = normalizeSlashes(path.join(relativeDir, entry.name));
      const absPath = path.join(gfxRoot, relPath);
      if (entry.isDirectory()) {
        queue.push(relPath);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      const stat = await fs.stat(absPath);
      files.push({
        id: relPath,
        name: entry.name,
        relPath,
        size: stat.size,
        ext,
        isImage: IMAGE_EXTENSIONS.has(ext)
      });
    }
  }

  return files.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function rememberUploads(files, relativePaths) {
  const remembered = [];

  files.forEach((file, index) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const relativePath = normalizeSlashes(relativePaths[index] || file.originalname);
    const record = {
      id: crypto.randomUUID(),
      storedPath: file.path,
      originalName: file.originalname,
      relativePath,
      size: file.size,
      ext,
      isImage: IMAGE_EXTENSIONS.has(ext),
      uploadedAt: Date.now()
    };
    uploadedFiles.set(record.id, record);
    remembered.push({
      id: record.id,
      originalName: record.originalName,
      relativePath: record.relativePath,
      size: record.size,
      ext: record.ext,
      isImage: record.isImage,
      uploadedAt: record.uploadedAt
    });
  });

  return remembered;
}

async function hashFile(filePath) {
  const data = await fs.readFile(filePath);
  return crypto.createHash('md5').update(data).digest('hex');
}

async function backupFiles(gameName, mappings, gfxRoot) {
  const uniqueTargets = Array.from(new Set(mappings.map(item => normalizeSlashes(item.target)).filter(Boolean)));
  if (!uniqueTargets.length) {
    return 0;
  }

  const backupDir = path.join(BACKUP_ROOT, gameName);
  await fs.mkdir(backupDir, { recursive: true });

  let backedUp = 0;
  for (const target of uniqueTargets) {
    const sourceFile = path.resolve(gfxRoot, target);
    if (!isWithinRoot(gfxRoot, sourceFile)) {
      continue;
    }
    if (!fssync.existsSync(sourceFile)) {
      continue;
    }

    const backupFile = path.join(backupDir, target);
    await fs.mkdir(path.dirname(backupFile), { recursive: true });
    await fs.copyFile(sourceFile, backupFile);
    backedUp += 1;
  }

  if (backedUp) {
    pushLog(`Zaloha ${backedUp} souboru pro ${gameName}`);
  }
  return backedUp;
}

async function restoreBackup(gameName, gfxRoot) {
  const backupDir = path.join(BACKUP_ROOT, gameName);
  if (!fssync.existsSync(backupDir)) {
    throw new Error('Zaloha pro tuhle hru neexistuje');
  }

  const relFiles = [];
  const queue = [''];
  while (queue.length) {
    const relativeDir = queue.pop();
    const absDir = path.join(backupDir, relativeDir);
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const relPath = normalizeSlashes(path.join(relativeDir, entry.name));
      if (entry.isDirectory()) {
        queue.push(relPath);
      } else {
        relFiles.push(relPath);
      }
    }
  }

  let restored = 0;
  for (const relPath of relFiles) {
    const sourceFile = path.join(backupDir, relPath);
    const targetFile = path.resolve(gfxRoot, relPath);
    if (!isWithinRoot(gfxRoot, targetFile)) {
      continue;
    }

    await fs.mkdir(path.dirname(targetFile), { recursive: true });
    await fs.copyFile(sourceFile, targetFile);
    restored += 1;
  }

  return restored;
}

async function mergeBuildList(games) {
  const buildConfig = await loadWritableBuildConfig();
  const buildList = parseBuildList(buildConfig.gameBuildList);
  const buildSet = new Set(buildList);
  const added = [];

  for (const game of games) {
    if (!buildSet.has(game)) {
      buildSet.add(game);
      buildList.push(game);
      added.push(game);
    }
  }

  buildConfig.gameBuildList = buildList.join(',');
  await writeJsonAtomic(state.propertiesPath, buildConfig);
  if (added.length) {
    pushLog(`properties.build.json doplneno o: ${added.join(', ')}`);
  }

  return { buildList, added };
}

async function getServerStatus() {
  const runConfig = await loadRunConfig();
  const buildConfig = await loadBuildConfig();
  const localPort = Number(runConfig.localPort || 3000);
  const hotReloadPort = Number(runConfig.hotReloadPort || 0);
  const isPortReachable = port => new Promise(resolve => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/casino-games/',
        timeout: 1500
      },
      res => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );

    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
  const isTcpPortInUse = port => new Promise(resolve => {
    if (!port) {
      resolve(false);
      return;
    }
    const socket = new (require('net').Socket)();
    let settled = false;

    const finish = value => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(value);
    };

    socket.setTimeout(700);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, '127.0.0.1');
  });

  const serverRunning = await isPortReachable(localPort);
  const hotReloadPortInUse = hotReloadPort ? await isTcpPortInUse(hotReloadPort) : false;

  return {
    localPort,
    hotReloadPort,
    hotReloadPortInUse,
    hotReloadEnabled: !!runConfig.hotReloadEnabled,
    serverUrl: runConfig.serverUrl || '',
    buildList: parseBuildList(buildConfig.gameBuildList),
    serverRunning,
    managedPid: runningStartProcess && runningStartProcess.exitCode === null ? runningStartProcess.pid : null
  };
}

async function findWcgamesStartProcesses() {
  if (process.platform === 'win32') {
    return [];
  }

  const processes = await new Promise((resolve, reject) => {
    const proc = spawn('ps', ['-eo', 'pid=,args='], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';

    proc.on('error', reject);

    proc.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });
    proc.on('close', code => {
      if (code !== 0) {
        reject(new Error(stderr || `ps exited ${code}`));
        return;
      }
      resolve(stdout);
    });
  });

  const result = [];
  for (const line of String(processes).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const match = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!match) {
      continue;
    }

    const pid = Number(match[1]);
    const args = match[2];
    if (!/\bnode\b/.test(args) || !/\bstart\.js\b/.test(args)) {
      continue;
    }

    try {
      const cwd = await fs.realpath(`/proc/${pid}/cwd`);
      if (path.resolve(cwd) === path.resolve(state.wcgamesRoot)) {
        result.push({ pid, args });
      }
    } catch {
      // process may already be gone
    }
  }

  return result;
}

async function stopManagedStartProcess(reason = 'restart') {
  if (!runningStartProcess || runningStartProcess.exitCode !== null) {
    return { stopped: false, count: 0, managed: true };
  }

  pushLog(`Zastavuji spravovany wcgames start.js (PID ${runningStartProcess.pid}) kvuli ${reason}`);
  try {
    runningStartProcess.kill('SIGTERM');
  } catch {
    runningStartProcess = null;
    return { stopped: false, count: 0, managed: true };
  }

  const exited = await waitForProcessExit(runningStartProcess.pid, 3000);
  if (!exited) {
    try {
      runningStartProcess.kill('SIGKILL');
    } catch {
      // ignore
    }
  }

  runningStartProcess = null;
  return { stopped: true, count: 1, managed: true };
}

async function waitForProcessExit(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await sleep(150);
    } catch {
      return true;
    }
  }
  return false;
}

async function findPidsUsingPorts(ports) {
  const wantedPorts = Array.from(new Set((ports || []).map(Number).filter(Boolean)));
  if (!wantedPorts.length) {
    return [];
  }

  if (process.platform === 'win32') {
    const output = await new Promise((resolve, reject) => {
      const proc = spawn('cmd.exe', ['/c', 'netstat -ano'], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';

      proc.on('error', reject);
      proc.stdout.on('data', chunk => {
        stdout += chunk.toString();
      });
      proc.stderr.on('data', chunk => {
        stderr += chunk.toString();
      });
      proc.on('close', code => {
        if (code !== 0) {
          reject(new Error(stderr || `netstat exited ${code}`));
          return;
        }
        resolve(stdout);
      });
    });

    const pids = new Set();
    for (const line of String(output).split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) {
        continue;
      }
      for (const port of wantedPorts) {
        if (!line.includes(`:${port}`)) {
          continue;
        }
        const match = line.trim().match(/(\d+)\s*$/);
        if (match) {
          pids.add(Number(match[1]));
        }
      }
    }
    return Array.from(pids);
  }

  const output = await new Promise((resolve, reject) => {
    const proc = spawn('ss', ['-ltnp'], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';

    proc.on('error', reject);
    proc.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });
    proc.on('close', code => {
      if (code !== 0) {
        reject(new Error(stderr || `ss exited ${code}`));
        return;
      }
      resolve(stdout);
    });
  });

  const pids = new Set();
  for (const line of String(output).split('\n')) {
    for (const port of wantedPorts) {
      if (!line.includes(`:${port}`)) {
        continue;
      }
      for (const match of line.matchAll(/pid=(\d+)/g)) {
        pids.add(Number(match[1]));
      }
    }
  }
  return Array.from(pids);
}

async function stopWcgamesProcesses(reason = 'restart', ports = []) {
  const managedStop = await stopManagedStartProcess(reason);

  let processes = [];
  try {
    processes = process.platform === 'win32'
      ? (await findPidsUsingPorts(ports)).map(pid => ({ pid, args: `port-match:${pid}` }))
      : await findWcgamesStartProcesses();
  } catch (error) {
    pushLog(`Process scan preskocen: ${error.message}`);
    return managedStop;
  }

  const skipPids = new Set([process.pid]);
  if (managedStop.stopped && runningStartProcess?.pid) {
    skipPids.add(runningStartProcess.pid);
  }
  processes = processes.filter(item => !skipPids.has(item.pid));

  if (!processes.length) {
    return managedStop;
  }

  pushLog(`Zastavuji wcgames start.js procesy (${processes.map(item => item.pid).join(', ')}) kvuli ${reason}`);

  for (const proc of processes) {
    try {
      process.kill(proc.pid, 'SIGTERM');
    } catch {
      // ignore already dead pids
    }
  }

  for (const proc of processes) {
    const exited = await waitForProcessExit(proc.pid, 3000);
    if (!exited) {
      try {
        process.kill(proc.pid, 'SIGKILL');
      } catch {
        // ignore already dead pids
      }
    }
  }

  return {
    stopped: true,
    count: processes.length + (managedStop.count || 0),
    pids: processes.map(item => item.pid)
  };
}

function startWcgames() {
  if (!fssync.existsSync(state.startScriptPath)) {
    throw new Error('start.js nebyl nalezen');
  }

  if (runningStartProcess && runningStartProcess.exitCode === null) {
    return { started: false, alreadyStarting: true, pid: runningStartProcess.pid };
  }

  const nodeExecutable = process.execPath;
  const proc = spawn(nodeExecutable, ['start.js'], {
    cwd: state.wcgamesRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env }
  });
  const startState = {
    lastErrorText: '',
    lastOutputText: ''
  };

  runningStartProcess = proc;
  pushLog(`Spoustim wcgames start.js (PID ${proc.pid}) pres ${nodeExecutable}`);

  proc.stdout.on('data', chunk => {
    const text = chunk.toString().trimEnd();
    if (text) {
      startState.lastOutputText = text;
      pushLog(text);
    }
  });
  proc.stderr.on('data', chunk => {
    const text = chunk.toString().trimEnd();
    if (text) {
      startState.lastErrorText = text;
      pushLog(`ERR ${text}`);
    }
  });
  proc.on('error', error => {
    startState.lastErrorText = error.message;
    pushLog(`ERR spawn start.js: ${error.message}`);
    runningStartProcess = null;
  });
  proc.on('exit', (code, signal) => {
    pushLog(`wcgames start.js skoncil (code ${code}, signal ${signal || 'none'})`);
    runningStartProcess = null;
  });

  return { started: true, pid: proc.pid, proc, startState };
}

async function waitForImmediateStartOutcome(startInfo, timeoutMs = 5000) {
  return await new Promise(resolve => {
    let settled = false;

    const timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({ failed: false });
    }, timeoutMs);

    function onExit(code, signal) {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        failed: true,
        code,
        signal,
        message: summarizeStartFailure(
          startInfo.startState.lastErrorText || startInfo.startState.lastOutputText
        )
      });
    }

    function cleanup() {
      clearTimeout(timeout);
      startInfo.proc.off('exit', onExit);
    }

    startInfo.proc.once('exit', onExit);
  });
}

async function startOrRestartWcgames(reason = 'build', ports = []) {
  await stopWcgamesProcesses(reason, ports);
  const startInfo = startWcgames();
  const startOutcome = await waitForImmediateStartOutcome(startInfo);
  if (startOutcome.failed) {
    pushLog(`wcgames start failed: ${startOutcome.message}`);
    return {
      started: false,
      pid: startInfo.pid,
      startError: startOutcome.message
    };
  }
  return {
    started: startInfo.started,
    pid: startInfo.pid,
    startError: ''
  };
}

async function ensureWcgamesStartedOnBoot() {
  const startupBuildList = await pruneBuildListToExistingGames('startup');
  if (!startupBuildList.length) {
    pushLog('Startup auto-start preskocen, properties.build.json nema zadnou hru v gameBuildList');
    return;
  }

  const status = await getServerStatus();

  if (status.serverRunning) {
    pushLog(`Startup auto-start preskocen, wcgames uz bezi na portu ${status.localPort}`);
    return;
  }

  if (status.hotReloadPortInUse) {
    pushLog(`Startup auto-start preskocen, hotReload port ${status.hotReloadPort} uz je obsazeny`);
    return;
  }

  pushLog('Startup auto-start spousti wcgames start.js');
  await startOrRestartWcgames('startup', [status.localPort, status.hotReloadPort]);
}

function getUploadResponse(record) {
  return {
    id: record.id,
    originalName: record.originalName,
    relativePath: record.relativePath,
    size: record.size,
    ext: record.ext,
    isImage: record.isImage,
    uploadedAt: record.uploadedAt
  };
}

app.get('/api/config', async (_req, res) => {
  const runConfig = await loadRunConfig();
  res.json({
    wcgamesRoot: state.wcgamesRoot,
    casinoGamesRoot: state.casinoGamesRoot,
    propertiesPath: state.propertiesPath,
    startScriptPath: state.startScriptPath,
    localPort: Number(runConfig.localPort || 3000),
    gitAuth: {
      username: state.gitAuth.username || '',
      configured: hasGitAuth(state.gitAuth)
    }
  });
});

app.post('/api/config/path', async (req, res) => {
  try {
    await updateRoots(req.body?.wcgamesRoot, true);
    const runConfig = await loadRunConfig();
    res.json({
      ok: true,
      wcgamesRoot: state.wcgamesRoot,
      localPort: Number(runConfig.localPort || 3000)
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/config/git-auth', async (req, res) => {
  try {
    const action = String(req.body?.action || 'save').trim();
    if (action === 'clear') {
      state.gitAuth = { username: '', password: '' };
      await saveConfigToDisk();
      pushLog('Git auth lokalne smazan z config.local.json');
      res.json({ ok: true, username: '', configured: false });
      return;
    }

    const gitAuth = normalizeGitAuth(req.body?.gitAuth || null);
    if (!hasGitAuth(gitAuth)) {
      throw new Error('Vypln Git user i token/heslo pro ulozeni');
    }
    state.gitAuth = gitAuth;
    await saveConfigToDisk();
    pushLog(`Git auth lokalne ulozen pro user ${gitAuth.username}`);
    res.json({ ok: true, username: gitAuth.username, configured: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/git/status', async (_req, res) => {
  try {
    res.json(await getGitStatus());
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/git/branches', async (req, res) => {
  try {
    const query = String(req.query?.q || '').trim();
    const refresh = String(req.query?.refresh || '').trim() === '1';
    let gitWarning = '';
    if (refresh) {
      const originUrl = await ensureGitRemoteUrl();
      if (originUrl.toLowerCase().startsWith('http://') && !hasGitAuth(resolveGitAuth(null))) {
        gitWarning = 'Fetch preskocen: Git origin pouziva HTTP a neni ulozeny Git user + token/heslo. Zobrazuju jen lokalne zname branche.';
        pushLog(gitWarning);
      } else {
        const gitOptions = getGitAuthOptions(null, originUrl);
        pushLog(summarizeGitAuthUsage(null));
        pushLog('Git fetch origin --prune pro obnoveni seznamu branchi');
        const fetchResult = await runGitCommand(['fetch', 'origin', '--prune'], { allowNonZero: true, gitOptions });
        if (fetchResult.code !== 0) {
          gitWarning = `Fetch selhal, pouzivam naposledy zname refs: ${summarizeGitFailure(fetchResult.stderr || fetchResult.stdout)}`;
          pushLog(gitWarning);
        }
      }
    }
    const [gitStatus, branches] = await Promise.all([
      getGitStatus(),
      listGitBranches(query)
    ]);
    res.json({
      currentBranch: gitStatus.currentBranch,
      branches,
      gitWarning
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/git/branches/refresh', async (req, res) => {
  try {
    const query = String(req.body?.q || '').trim();
    const gitAuth = req.body?.gitAuth || null;
    let gitWarning = '';

    const originUrl = await ensureGitRemoteUrl();
    if (originUrl.toLowerCase().startsWith('http://') && !hasGitAuth(resolveGitAuth(gitAuth))) {
      gitWarning = 'Fetch preskocen: Git origin pouziva HTTP a neni vyplneny Git user + token/heslo. Zobrazuju jen lokalne zname branche.';
      pushLog(gitWarning);
    } else {
      const gitOptions = getGitAuthOptions(gitAuth, originUrl);
      pushLog(summarizeGitAuthUsage(gitAuth));
      pushLog('Git fetch origin --prune pro obnoveni seznamu branchi');
      const fetchResult = await runGitCommand(['fetch', 'origin', '--prune'], { allowNonZero: true, gitOptions });
      if (fetchResult.code !== 0) {
        gitWarning = `Fetch selhal, pouzivam naposledy zname refs: ${summarizeGitFailure(fetchResult.stderr || fetchResult.stdout)}`;
        pushLog(gitWarning);
      }
    }

    const [gitStatus, branches] = await Promise.all([
      getGitStatus(),
      listGitBranches(query)
    ]);
    res.json({
      currentBranch: gitStatus.currentBranch,
      branches,
      gitWarning
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/git/update', async (req, res) => {
  const requestedBranch = String(req.body?.branch || '').trim();
  const gitAuth = req.body?.gitAuth || null;

  let runtimeBefore = null;
  let stoppedRunningWcgames = false;

  try {
    const gitStatusBefore = await getGitStatus();
    await requireGitAuthForInsecureRemote(gitAuth);
    runtimeBefore = await getServerStatus();
    const targetBranch = requestedBranch || gitStatusBefore.currentBranch;
    const hadRunningWcgames = runtimeBefore.serverRunning || runtimeBefore.hotReloadPortInUse || !!runtimeBefore.managedPid;

    if (gitStatusBefore.dirty) {
      throw new Error('wcgames git working tree neni cisty. Commitni nebo stashni zmeny a zkus branch update znovu.');
    }
    if (!targetBranch || targetBranch.startsWith('detached@')) {
      throw new Error('Vyber konkretni branch, aktualne jsi na detached HEAD');
    }

    if (hadRunningWcgames) {
      pushLog(`Git update pro ${targetBranch} zastavi bezici wcgames pred checkoutem`);
      await stopWcgamesProcesses(`git-update-${targetBranch}`, [runtimeBefore.localPort, runtimeBefore.hotReloadPort]);
      stoppedRunningWcgames = true;
    }

    const gitStatus = await checkoutAndUpdateBranch(targetBranch, { gitAuth });
    const branchChanged = gitStatus.currentBranch !== gitStatusBefore.currentBranch;
    const buildList = branchChanged
      ? await clearBuildList(`branch-switch-${gitStatusBefore.currentBranch}-to-${gitStatus.currentBranch}`)
      : parseBuildList((await loadBuildConfig()).gameBuildList);

    let startInfo = { started: false, pid: null, startError: '' };
    if (hadRunningWcgames && buildList.length) {
      startInfo = await startOrRestartWcgames(`git-update-${targetBranch}`, [runtimeBefore.localPort, runtimeBefore.hotReloadPort]);
    } else if (hadRunningWcgames && branchChanged) {
      pushLog(`wcgames zustal zastaveny po branch switchi na ${targetBranch}, protoze build list je prazdny. Vyber hru a dej Build + start hry.`);
    }

    const [branches, serverStatus] = await Promise.all([
      listGitBranches(''),
      getServerStatus()
    ]);

    res.json({
      ok: true,
      gitStatus,
      buildList,
      branches,
      restartedWcgames: hadRunningWcgames,
      serverStatus: { ...serverStatus, ...startInfo }
    });
  } catch (error) {
    pushLog(`Git branch update failed: ${error.message}`);
    if (stoppedRunningWcgames) {
      pushLog('Git branch update selhal po zastaveni wcgames; proces zustal zastaveny');
    }
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/git/revert-and-update', async (req, res) => {
  const requestedBranch = String(req.body?.branch || '').trim();
  const gitAuth = req.body?.gitAuth || null;

  let runtimeBefore = null;
  let stoppedRunningWcgames = false;

  try {
    const gitStatusBefore = await getGitStatus();
    await requireGitAuthForInsecureRemote(gitAuth);
    runtimeBefore = await getServerStatus();
    const targetBranch = requestedBranch || gitStatusBefore.currentBranch;
    const hadRunningWcgames = runtimeBefore.serverRunning || runtimeBefore.hotReloadPortInUse || !!runtimeBefore.managedPid;

    if (!targetBranch || targetBranch.startsWith('detached@')) {
      throw new Error('Vyber konkretni branch, aktualne jsi na detached HEAD');
    }

    if (hadRunningWcgames) {
      pushLog(`Git revert+update pro ${targetBranch} zastavi bezici wcgames pred checkoutem`);
      await stopWcgamesProcesses(`git-revert-update-${targetBranch}`, [runtimeBefore.localPort, runtimeBefore.hotReloadPort]);
      stoppedRunningWcgames = true;
    }

    await revertGitWorktree();
    const gitStatus = await checkoutAndUpdateBranch(targetBranch, { gitAuth });
    const branchChanged = gitStatus.currentBranch !== gitStatusBefore.currentBranch;
    const buildList = branchChanged
      ? await clearBuildList(`branch-switch-${gitStatusBefore.currentBranch}-to-${gitStatus.currentBranch}`)
      : parseBuildList((await loadBuildConfig()).gameBuildList);

    let startInfo = { started: false, pid: null, startError: '' };
    if (hadRunningWcgames && buildList.length) {
      startInfo = await startOrRestartWcgames(`git-revert-update-${targetBranch}`, [runtimeBefore.localPort, runtimeBefore.hotReloadPort]);
    } else if (hadRunningWcgames && branchChanged) {
      pushLog(`wcgames zustal zastaveny po branch switchi na ${targetBranch}, protoze build list je prazdny. Vyber hru a dej Build + start hry.`);
    }

    const [branches, serverStatus] = await Promise.all([
      listGitBranches(''),
      getServerStatus()
    ]);

    res.json({
      ok: true,
      gitStatus,
      buildList,
      branches,
      reverted: true,
      restartedWcgames: hadRunningWcgames,
      serverStatus: { ...serverStatus, ...startInfo }
    });
  } catch (error) {
    pushLog(`Git revert+update failed: ${error.message}`);
    if (stoppedRunningWcgames) {
      pushLog('Git revert+update selhal po zastaveni wcgames; proces zustal zastaveny');
    }
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/status', async (_req, res) => {
  try {
    res.json(await getServerStatus());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/logs', (_req, res) => {
  res.json({ logs: logBuffer });
});

app.get('/api/logs/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  logClients.add(res);
  for (const entry of logBuffer) {
    res.write(`data: ${entry}\n\n`);
  }

  req.on('close', () => {
    logClients.delete(res);
  });
});

app.get('/api/games', async (_req, res) => {
  try {
    const [games, status] = await Promise.all([listGames(), getServerStatus()]);
    res.json({ games, buildList: status.buildList });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/games/:game/files', async (req, res) => {
  try {
    res.json({ files: await listGfxFiles(req.params.game) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/games/:game/file', async (req, res) => {
  try {
    const relPath = normalizeSlashes(req.query.path);
    if (!relPath) {
      return res.status(400).json({ error: 'path chybi' });
    }

    const { gfxRoot } = await ensureGameExists(req.params.game);
    const absoluteFile = path.resolve(gfxRoot, relPath);
    if (!isWithinRoot(gfxRoot, absoluteFile)) {
      return res.status(400).json({ error: 'Neplatna cesta souboru' });
    }
    if (!fssync.existsSync(absoluteFile)) {
      return res.status(404).json({ error: 'Soubor nenalezen' });
    }

    res.sendFile(absoluteFile);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/uploads', upload.array('files'), (req, res) => {
  if (!req.files || !req.files.length) {
    return res.status(400).json({ error: 'Nebyl nahran zadny soubor' });
  }

  const relativePaths = Array.isArray(req.body.relativePaths)
    ? req.body.relativePaths
    : req.body.relativePaths
      ? [req.body.relativePaths]
      : [];

  const uploaded = rememberUploads(req.files, relativePaths);
  pushLog(`Nahrano ${uploaded.length} novych souboru`);
  res.json({ uploaded });
});

app.get('/api/uploads', (_req, res) => {
  res.json({
    uploads: Array.from(uploadedFiles.values()).map(getUploadResponse)
  });
});

app.get('/api/uploads/:id/file', (req, res) => {
  const record = uploadedFiles.get(req.params.id);
  if (!record || !record.storedPath || !fssync.existsSync(record.storedPath)) {
    return res.status(404).json({ error: 'Upload nenalezen' });
  }
  res.sendFile(path.resolve(record.storedPath));
});

app.post('/api/prepare', async (req, res) => {
  const game = String(req.body?.game || '').trim();
  if (!game) {
    return res.status(400).json({ error: 'game chybi' });
  }

  try {
    await ensureGameExists(game);
    const statusBefore = await getServerStatus();
    const { buildList, added } = await mergeBuildList([game]);
    const addedNewGame = added.length > 0;
    const shouldBuild = addedNewGame || (!statusBefore.serverRunning && !statusBefore.hotReloadPortInUse);
    const skippedBecauseRunning = statusBefore.serverRunning && !addedNewGame;
    const skippedBecauseHotReloadBusy = statusBefore.hotReloadPortInUse && !statusBefore.serverRunning && !addedNewGame;
    const startInfo = shouldBuild
      ? await startOrRestartWcgames(`prepare-${game}`, [statusBefore.localPort, statusBefore.hotReloadPort])
      : { started: false, pid: null, startError: '' };
    const runStatus = await getServerStatus();

    if (addedNewGame && (statusBefore.serverRunning || statusBefore.hotReloadPortInUse)) {
      pushLog(`Prepare pro ${game} nasel novou hru v build listu, proto restartoval wcgames`);
    } else if (skippedBecauseRunning) {
      pushLog(`wcgames uz bezel, prepare pro ${game} jen upravil build list bez restartu`);
    } else if (skippedBecauseHotReloadBusy) {
      pushLog(`hotReload port ${statusBefore.hotReloadPort} uz je obsazeny, prepare pro ${game} preskocil start`);
    }

    res.json({
      ok: true,
      buildList,
      added,
      serverStatus: { ...runStatus, ...startInfo },
      buildTriggered: shouldBuild,
      skippedBecauseRunning,
      skippedBecauseHotReloadBusy
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/apply', async (req, res) => {
  const game = String(req.body?.game || '').trim();
  const mappings = Array.isArray(req.body?.mappings) ? req.body.mappings : null;

  if (!game) {
    return res.status(400).json({ error: 'game chybi' });
  }
  if (!mappings || !mappings.length) {
    return res.status(400).json({ error: 'mappings musi byt nepradne pole' });
  }

  try {
    const { gfxRoot } = await ensureGameExists(game);
    const statusBefore = await getServerStatus();
    const { buildList, added } = await mergeBuildList([game]);
    await backupFiles(game, mappings, gfxRoot);

    const replaced = [];
    const duplicates = [];
    for (const mapping of mappings) {
      const target = normalizeSlashes(mapping.target);
      const replacementId = String(mapping.replacementId || '').trim();
      if (!target || !replacementId) {
        continue;
      }

      const uploadRecord = uploadedFiles.get(replacementId);
      if (!uploadRecord) {
        throw new Error(`Upload ${replacementId} uz neexistuje`);
      }

      const targetFile = path.resolve(gfxRoot, target);
      if (!isWithinRoot(gfxRoot, targetFile)) {
        throw new Error(`Neplatny cil ${target}`);
      }

      if (fssync.existsSync(targetFile)) {
        const [sourceHash, targetHash] = await Promise.all([
          hashFile(uploadRecord.storedPath),
          hashFile(targetFile)
        ]);
        if (sourceHash === targetHash) {
          duplicates.push(target);
          continue;
        }
      }

      await fs.mkdir(path.dirname(targetFile), { recursive: true });
      await fs.copyFile(uploadRecord.storedPath, targetFile);
      replaced.push({
        target,
        source: uploadRecord.originalName
      });
    }

    if (!replaced.length && duplicates.length) {
      throw new Error(`Vsechny nahrady jsou identicke: ${duplicates.join(', ')}`);
    }

    let startInfo = null;
    const addedNewGame = added.length > 0;
    const shouldBuild = addedNewGame || (!statusBefore.serverRunning && !statusBefore.hotReloadPortInUse);
    const skippedBecauseRunning = statusBefore.serverRunning && !addedNewGame;
    const skippedBecauseHotReloadBusy = statusBefore.hotReloadPortInUse && !statusBefore.serverRunning && !addedNewGame;
    if (shouldBuild) {
      startInfo = await startOrRestartWcgames(`apply-${game}`, [statusBefore.localPort, statusBefore.hotReloadPort]);
    } else if (skippedBecauseRunning) {
      pushLog(`wcgames uz bezel, apply pro ${game} pouzil jen hot reload workflow bez restartu`);
    } else if (skippedBecauseHotReloadBusy) {
      pushLog(`hotReload port ${statusBefore.hotReloadPort} uz je obsazeny, apply pro ${game} preskocil start`);
    }
    const runStatus = await getServerStatus();

    pushLog(`Aplikovano ${replaced.length} gfx souboru pro ${game}`);
    if (duplicates.length) {
      pushLog(`Preskoceno ${duplicates.length} stejnych souboru`);
    }

    res.json({
      ok: true,
      replaced,
      duplicates,
      buildList,
      buildTriggered: shouldBuild,
      skippedBecauseRunning,
      skippedBecauseHotReloadBusy,
      serverStatus: { ...runStatus, ...(startInfo || {}) }
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/rollback', async (req, res) => {
  const game = String(req.body?.game || '').trim();
  if (!game) {
    return res.status(400).json({ error: 'game chybi' });
  }

  try {
    const { gfxRoot } = await ensureGameExists(game);
    const restored = await restoreBackup(game, gfxRoot);
    pushLog(`Obnoveno ${restored} souboru zalohy pro ${game}`);
    res.json({ ok: true, restored });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.use((req, res) => {
  res.status(404).json({ error: `Neznama route ${req.method} ${req.originalUrl}` });
});

loadConfigFromDisk()
  .catch(error => {
    console.error(error);
  })
  .finally(() => {
    app.listen(PORT, () => {
      pushLog(`GFX HotSwap bezi na http://localhost:${PORT}`);
      pushLog(`Pouzivam wcgames root: ${state.wcgamesRoot}`);
      ensureWcgamesStartedOnBoot().catch(error => {
        pushLog(`Startup auto-start selhal: ${error.message}`);
      });
    });
  });
