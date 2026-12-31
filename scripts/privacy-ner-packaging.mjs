import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, readFile, readdir, lstat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))
const revision = '56988fbffdd37d4b0f477066457ddab8b197b3dc'
const upstream = `https://huggingface.co/QuantumNous/astrlink-guard/resolve/${revision}/`
const noticesBlob = '588beb9e7b994c47feaf86cbfe8025f4f8a6106d'
const runtimeNotices = ['PYTHON-LICENSE.txt', 'TOKENIZERS-LICENSE.txt', 'ONNXRUNTIME-LICENSE.txt', 'ONNXRUNTIME-NOTICES.txt']
const tokenizerSource = {
  url: 'https://files.pythonhosted.org/packages/c2/2f/402986d0823f8d7ca139d969af2917fefaa9b947d1fb32f6168c509f2492/tokenizers-0.21.4.tar.gz',
  archive: 'fa23f85fbc9a02ec5c6978da172cdcbac23498c3ca9f3645c5c68740ac007880',
  license: 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4',
}
const models = {
  'config.json': '2c20003590d642e273c03c4c7c82d9849fa75f64bf29a71ec0a0c9a20ba4a150',
  'tokenizer.json': '0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4',
  'model_int8.onnx': '0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a',
  'model_int8.onnx_data': '0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067',
}
const targets = new Set(['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64'])
const current = `${process.platform}-${process.arch}`
const stageRoot = root => join(root, 'resources', 'privacy-ner', 'staged')
const workerName = target => target.startsWith('win32-') ? 'privacy-ner.exe' : 'privacy-ner'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const absent = error => error?.code === 'ENOENT'
const licenseName = /^(?:LICENSE|README\.md|licenses\/(?:[^\\/\x00-\x1f]+\/)*[^\\/\x00-\x1f]+)$/u
const validLicense = path => licenseName.test(path) && !path.split('/').some(part => part === '.' || part === '..' || /[:*?"<>|]/.test(part))
// The newer Windows CPU wheel fails to initialize on the development host.
const onnxVersion = process.platform === 'win32' ? '1.20.1' : '1.23.2'
const dependencies = ['pyinstaller==6.18.0', 'pyinstaller-hooks-contrib==2025.10', 'numpy==1.26.4', `onnxruntime==${onnxVersion}`, 'tokenizers==0.21.4']

function run(file, args, opts = {}) {
  const result = spawnSync(file, args, { windowsHide: true, timeout: 300_000, ...opts })
  if (result.error || result.status !== 0) throw new Error(`${basename(file)} failed (${result.error?.code ?? result.status})`)
  return result.stdout
}

async function fetched(path, maxBytes, url = upstream + path.split('/').map(encodeURIComponent).join('/')) {
  const response = await fetch(url, { signal: AbortSignal.timeout(210_000) })
  if (!response.ok || !response.body) throw new Error(`Cannot fetch pinned NER resource ${path}: HTTP ${response.status}`)
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > maxBytes) throw new Error(`Oversized NER resource: ${path}`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function put(destination, bytes, expected) {
  if (digest(bytes) !== expected) throw new Error(`Incorrect NER checksum: ${basename(destination)}`)
  await mkdir(dirname(destination), { recursive: true })
  await writeFile(destination, bytes)
}

async function ensureModel(stage, modelCache) {
  for (const [name, expected] of Object.entries(models)) {
    const dest = join(stage, 'model', name)
    const cached = await readFile(dest).catch(error => { if (!absent(error)) throw error })
    if (cached && digest(cached) === expected) continue
    const bytes = modelCache ? await readFile(join(modelCache, name)) : await fetched(`int8/${name}`, 40 * 1024 * 1024)
    await put(dest, bytes, expected)
  }
}

function licenseEntries(bytes) {
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  if (blob !== noticesBlob) throw new Error('Unexpected pinned NER attribution manifest')
  const entries = []
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    const item = /^([a-f0-9]{64})\s+\*?(?:\.\/)?(.+)$/.exec(line)
    if (item && validLicense(item[2])) entries.push([item[2], item[1]])
  }
  if (entries.length > 512 || new Set(entries.map(([path]) => path)).size !== entries.length ||
      !['LICENSE', 'README.md', 'licenses/MiniLM-MIT.txt', 'licenses/SOURCES.json'].every(name => entries.some(([path]) => path === name))) {
    throw new Error('Pinned NER attribution manifest is incomplete')
  }
  return entries
}

async function ensureLicenses(stage) {
  const directory = join(stage, 'notices')
  const manifest = join(directory, 'SHA256SUMS')
  const sums = await readFile(manifest).catch(error => { if (!absent(error)) throw error; return fetched('SHA256SUMS', 256 * 1024) })
  const entries = licenseEntries(sums)
  for (let i = 0; i < entries.length; i += 8) await Promise.all(entries.slice(i, i + 8).map(async ([name, expected]) => {
    const dest = join(directory, name)
    const cached = await readFile(dest).catch(error => { if (!absent(error)) throw error })
    if (cached && digest(cached) === expected) return
    await put(dest, await fetched(name, 512 * 1024), expected)
  }))
  await writeFile(manifest, sums)
}

export async function verifyNerResources(directory, target) {
  if (!targets.has(target)) throw new Error(`Unsupported NER build target: ${target}`)
  for (const [name, expected] of Object.entries(models)) {
    if (digest(await readFile(join(directory, 'model', name))) !== expected) throw new Error(`Incorrect packaged NER model: ${name}`)
  }
  const notices = join(directory, 'notices')
  for (const [name, expected] of licenseEntries(await readFile(join(notices, 'SHA256SUMS')))) {
    if (digest(await readFile(join(notices, name))) !== expected) throw new Error(`Incorrect packaged NER attribution: ${name}`)
  }
  const runtime = join(directory, 'runtime')
  for (const name of runtimeNotices) if (!(await readFile(join(runtime, name))).length) throw new Error(`Missing NER runtime notice: ${name}`)
  const bin = await lstat(join(runtime, workerName(target)))
  if (!bin.isFile() || (!target.startsWith('win32-') && !(bin.mode & 0o111))) throw new Error('Missing executable NER worker')
  if (!(await lstat(join(runtime, '_internal'))).isDirectory() || !(await readdir(join(runtime, '_internal'))).length) {
    throw new Error('Missing bundled NER runtime libraries')
  }
}

export function smokeNerResources(directory, target) {
  if (target !== current) throw new Error('NER smoke requires a matching native runner')
  const sample = '📦这位客户名叫王小明，请联系他。'
  const names = ['王小明', '李小红', '张伟']
  const longSample = '📦' + Array.from({ length: 90 }, (_, i) => `这位客户名叫${names[i % names.length]}，请联系他。`).join('')
  const input = JSON.stringify({ id: 1, texts: [sample, longSample], until: Date.now() + 30_000 }) + '\n'
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const env = process.platform === 'win32' ? { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: '' } : { PATH: '', LC_ALL: 'C' }
  const stdout = run(join(directory, 'runtime', workerName(target)), ['--model', join(directory, 'model')],
    { input, encoding: 'utf8', env, timeout: 30_000 })
  const [ready, response] = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  if (ready?.ready !== 1 || response?.id !== 1 || !response.spans?.[0]?.some(([i, j, kind]) => kind === 'person' && sample.slice(i, j) === '王小明')) {
    throw new Error(`Bundled NER smoke failed for ${target}`)
  }
  const longSpans = response.spans?.[1] ?? []
  const matches = longSpans.filter(([i, j, kind]) => kind === 'person' && names.includes(longSample.slice(i, j)))
  const uniqueMatches = new Set(matches.map(([i, j]) => `${i}:${j}`))
  const tailMatched = matches.some(([, end]) => end > longSample.length - 30)
  // CPU kernels (AVX2/AVX-512) can shift a few borderline window-edge predictions.
  // Require broad coverage of all 90 names plus a hit in the tail window, not an exact count.
  if (uniqueMatches.size < 80 || !tailMatched) {
    throw new Error(`Bundled NER long-window smoke failed for ${target}: ${uniqueMatches.size}/90 unique matches, tail=${tailMatched}`)
  }
}

async function buildWorker(stage, source, python) {
  const build = join(stage, '.build')
  await mkdir(build, { recursive: true })
  const interpreter = join(build, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  run(python, ['-m', 'venv', join(build, 'venv')], { stdio: 'inherit' })
  run(interpreter, ['-m', 'pip', '--disable-pip-version-check', 'install', '--no-input', ...dependencies], { stdio: 'inherit' })
  run(interpreter, ['-m', 'PyInstaller', '--noconfirm', '--onedir', '--console', '--noupx', '--name', 'privacy-ner',
    '--distpath', join(build, 'dist'), '--workpath', join(build, 'work'), '--specpath', build,
    '--collect-binaries', 'onnxruntime', '--collect-data', 'onnxruntime',
    '--copy-metadata', 'onnxruntime', '--copy-metadata', 'tokenizers', '--copy-metadata', 'numpy',
    source], { stdio: 'inherit' })
  await cp(join(build, 'dist', 'privacy-ner'), join(stage, 'runtime'), { recursive: true, verbatimSymlinks: true })
  const runtime = join(stage, 'runtime')
  const [base, stdlib, site] = JSON.parse(run(interpreter, ['-c', "import json, sys, sysconfig; print(json.dumps([sys.base_prefix, sysconfig.get_path('stdlib'), sysconfig.get_path('purelib')]))"], { encoding: 'utf8' }))
  let pythonLicense
  for (const root of [base, stdlib]) for (const file of ['LICENSE.txt', 'LICENSE', 'LICENSE_PYTHON.txt']) {
    pythonLicense ??= await readFile(join(root, file)).catch(error => { if (!absent(error)) throw error })
  }
  if (!pythonLicense?.length) throw new Error('Bundled CPython license not found')
  await writeFile(join(runtime, 'PYTHON-LICENSE.txt'), pythonLicense)
  await cp(join(site, 'onnxruntime', 'LICENSE'), join(runtime, 'ONNXRUNTIME-LICENSE.txt'))
  await cp(join(site, 'onnxruntime', 'ThirdPartyNotices.txt'), join(runtime, 'ONNXRUNTIME-NOTICES.txt'))
  const archive = join(build, 'tokenizers-0.21.4.tar.gz')
  const cached = await readFile(archive).catch(error => { if (!absent(error)) throw error })
  if (!cached || digest(cached) !== tokenizerSource.archive) {
    await put(archive, await fetched('tokenizers source', 8 * 1024 * 1024, tokenizerSource.url), tokenizerSource.archive)
  }
  const license = run(interpreter, ['-c', "import sys, tarfile; sys.stdout.buffer.write(tarfile.open(sys.argv[1], 'r:gz').extractfile('tokenizers-0.21.4/tokenizers/LICENSE').read())", archive])
  await put(join(runtime, 'TOKENIZERS-LICENSE.txt'), license, tokenizerSource.license)
}

export async function prepareNer({ root = project, python = process.env.SEP_NER_BUILD_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3.12'), modelCache = process.env.SEP_NER_MODEL_CACHE } = {}) {
  if (!targets.has(current)) throw new Error(`Unsupported NER build target: ${current}`)
  const stage = join(stageRoot(root), current)
  await ensureModel(stage, modelCache)
  await ensureLicenses(stage)
  await buildWorker(stage, join(root, 'resources', 'privacy-ner', 'worker.py'), python)
  await verifyNerResources(stage, current)
  smokeNerResources(stage, current)
  return stage
}

export async function afterPrivacyNerPack(context) {
  const platform = context.electronPlatformName, arch = { 1: 'x64', 3: 'arm64' }[context.arch]
  const target = `${platform}-${arch}`
  const stage = join(stageRoot(context.packager.projectDir), target)
  const resources = platform === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources')
  await verifyNerResources(stage, target)
  const destination = join(resources, 'privacy-ner')
  for (const part of ['model', 'runtime', 'notices']) await cp(join(stage, part), join(destination, part), { recursive: true, verbatimSymlinks: true })
  await verifyNerResources(destination, target)
  if (target === current) smokeNerResources(destination, target)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv[2] === '--verify' && process.argv.length === 4) {
      const path = resolve(process.argv[3])
      await verifyNerResources(path, current)
      smokeNerResources(path, current)
      console.log(`Verified bundled offline NER: ${current}`)
    } else if (process.argv.length === 2) {
      console.log(`Prepared bundled offline NER: ${await prepareNer()}`)
    } else throw new Error('usage: privacy-ner-packaging.mjs [--verify <privacy-ner-directory>]')
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
