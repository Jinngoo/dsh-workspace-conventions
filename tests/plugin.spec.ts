/**
 * End-to-end wiring: drive the real `apply()` against the on-disk fixture.
 *
 * Everything else in this suite tests pure functions. This file is the only
 * place that proves the row actually registers what it claims — five prompt
 * sections in the right order, twelve tools, one skill provider, a
 * `tools/result` listener that turns a file touch into a rule injection, an
 * `agent/created` prewarm, and the per-call sandbox escalation path for global
 * writes.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'

import { apply, type Config } from '../src/index.ts'

/**
 * The switch tests below write `workspace.yml` after `apply()` has already
 * warmed its caches. Seeding is a live-provider convenience that creates the
 * starter file in a workspace that has none; here it would race the test's own
 * writes and is covered by workspace-config.spec directly.
 */
process.env['DSH_SEED_WORKSPACE_CONFIG'] = '0'

const WORKSPACE = fileURLToPath(new URL('./fixtures/workbuddy', import.meta.url))
const SKILL_DIR = join(WORKSPACE, '.workbuddy', 'skills', 'fixture-skill')

interface FakeAgent {
  readonly session: { readonly header: { readonly cwd: string } }
}

const AGENT: FakeAgent = { session: { header: { cwd: WORKSPACE } } }

interface Section {
  readonly name: string
  readonly order: number
  readonly text: (assembly: { readonly agent?: unknown }) => string
}

interface FakeTool {
  readonly name: string
  execute: (args: unknown, ...rest: unknown[]) => Promise<unknown>
}

/** The approval outcome vocabulary `approveEscalation` consumes. */
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One approval request as the approval seam receives it from `approveEscalation`. */
interface ApprovalRequest {
  readonly agent: unknown
  readonly toolName: string
  readonly callId: unknown
  readonly reason: string
  readonly signal?: AbortSignal
}

interface HarnessOptions {
  readonly globalRoot?: string
  readonly config?: Partial<Config>
  /** Overrides the default initiator; `undefined` models a call outside any initiator boundary. */
  readonly currentInitiator?: () => FakeAgent | undefined
  /** The policy `sandboxPolicy.resolve()` returns; omitted means unsandboxed. */
  readonly policy?: SandboxExecutionPolicy
  /** Stands in for `ctx.get('approval')`; omitted leaves the approval service uncomposed. */
  readonly approval?: (request: ApprovalRequest) => Promise<ApprovalOutcome>
}

/**
 * A context providing exactly the six services the row injects.
 *
 * The filesystem stands in for `ctx.fs` with real Node reads, so discovery,
 * parsing and rendering all run against the fixture's actual bytes.
 */
function harness(workspace: string = WORKSPACE, options: HarnessOptions = {}): {
  /** The prompt sections, carrying the agent they were mounted for. */
  sections: Section[] & { readonly agent: FakeAgent }
  tools: FakeTool[]
  emit: (event: string, ...args: unknown[]) => void
  /** The `tools/pre-execute` waterfall; `next` defaults to an allow. */
  preExecute: (
    call: unknown,
    next?: () => Promise<{ readonly kind: string }>,
  ) => unknown
  skillProvider: () => { list: (o: unknown) => Promise<readonly { name: string }[]> } | undefined
  /** Every `fs.writeText` call, including the sandbox policy the row passed with it. */
  writes: { readonly path: string, readonly content: string, readonly policy: SandboxExecutionPolicy | undefined }[]
  /** Every approval request that reached the approval seam. */
  approvalRequests: ApprovalRequest[]
} {
  const sections = [] as Section[] & { agent: FakeAgent }
  const tools: FakeTool[] = []
  const handlers = new Map<string, (...args: never[]) => unknown>()
  const writes: { readonly path: string, readonly content: string, readonly policy: SandboxExecutionPolicy | undefined }[] = []
  const approvalRequests: ApprovalRequest[] = []
  let factory: ((control: unknown) => unknown) | undefined
  const control = { invalidate: () => undefined, signal: new AbortController().signal }
  const agent: FakeAgent = { session: { header: { cwd: workspace } } }
  sections.agent = agent
  const approve = options.approval
  const approvalService = approve === undefined ? undefined : {
    request: async (request: ApprovalRequest): Promise<ApprovalOutcome> => {
      approvalRequests.push(request)
      return await approve(request)
    },
  }

  const ctx = {
    fs: {
      resolve: async (path: string) => ({ path, displayPath: path }),
      stat: async (target: { path: string }) => {
        try {
          const info = await stat(target.path, { bigint: true })
          // `version` is the freshness token the real `FsInfo` carries —
          // `FsInfo` has no mtime field, so the stub must not invent one. The
          // row revalidates its cached switches against this token; forming it
          // like the local backend (dev/ino/size/mtimeNs/ctimeNs) keeps the
          // stub honest about same-size rewrites.
          return {
            type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
            size: Number(info.size),
            version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
          }
        } catch { return undefined }
      },
      readText: async (target: { path: string }) => await readFile(target.path, 'utf8'),
      writeText: async (target: { path: string }, content: string, _expected?: unknown, _signal?: unknown, policy?: SandboxExecutionPolicy) => {
        writes.push({ path: target.path, content, policy })
        await mkdir(dirname(target.path), { recursive: true })
        await writeFile(target.path, content, 'utf8')
      },
      listDir: async (target: { path: string }) => (await readdir(target.path, { withFileTypes: true }))
        .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' })),
    },
    agents: { currentInitiator: options.currentInitiator ?? (() => agent) },
    systemPrompt: { context: (section: Section) => { sections.push(section); return () => undefined } },
    sandboxPolicy: { resolve: () => options.policy },
    tools: { register: (tool: FakeTool) => { tools.push(tool); return () => undefined } },
    skills: { registerProvider: (create: (control: unknown) => unknown) => { factory = create; return () => undefined } },
    effect: (fn: () => unknown) => fn(),
    on: (event: string, handler: (...args: never[]) => unknown) => { handlers.set(event, handler); return () => undefined },
    logger: { warn: () => undefined },
    get: (key: string) => key === 'approval' ? approvalService : undefined,
  }

  const config = {
    indexPromptBytes: 7000,
    rulesPromptBytes: 32 * 1024,
    ruleFileBytes: 16 * 1024,
    ...options.globalRoot !== undefined ? { globalRoot: options.globalRoot } : {},
    // Row-level switches under test override the defaults above.
    ...(options.config ?? {}),
  } as Config
  apply(ctx as never, config)

  return {
    sections,
    tools,
    emit: (event, ...args) => { handlers.get(event)?.(...(args as never[])) },
    preExecute: (call, next) => handlers.get('tools/pre-execute')?.(
      call as never,
      (next ?? (async () => ({ kind: 'allow' }))) as never,
    ),
    skillProvider: () => factory?.(control) as { list: (o: unknown) => Promise<readonly { name: string }[]> } | undefined,
    writes,
    approvalRequests,
  }
}

/** Poll until an asynchronous probe has populated the synchronous cache. */
async function settled(read: () => string, ready: (text: string) => boolean): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const text = read()
    if (ready(text)) return text
    await new Promise((resolve) => { setTimeout(resolve, 5) })
  }
  return read()
}

/**
 * Render one prompt section for the workspace its harness was built for.
 *
 * The agent comes from the harness rather than the module-level fixture: a
 * section renders for whatever workspace the caller names, so a helper that
 * always asked about the fixture would report the fixture's layers no matter
 * which workspace a test had configured.
 */
const section = (sections: readonly Section[] & { readonly agent?: FakeAgent }, name: string): string =>
  sections.find((entry) => entry.name === name)?.text({ agent: sections.agent ?? AGENT }) ?? ''

/**
 * A `tools/result` execution in the 0.4.0-rc.1 `ToolExecution` shape.
 *
 * The real event carries call identity, a token, and required cancellation
 * alongside the name/arguments/agent the row reads. Fixtures model the whole
 * shape so a future contract change cannot hide behind a minimal stub.
 */
function toolExecution(overrides: {
  readonly name?: string
  readonly arguments?: unknown
  readonly agent?: FakeAgent
  readonly signal?: AbortSignal
} = {}) {
  const callId = 'call-1'
  return {
    callId,
    rootCallId: callId,
    token: Symbol('tool-execution'),
    name: 'read',
    arguments: {},
    agent: AGENT,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/** A frozen successful `ToolExecutionResult` in the 0.4.0-rc.1 shape. */
const toolSuccess = () => ({ isError: false as const, value: null, content: [] })

/** A frozen failed `ToolExecutionResult` in the 0.4.0-rc.1 shape. */
const toolFailure = () => ({ isError: true as const, error: { code: 'E_TOOL', message: 'failed' }, content: [] })

describe('row wiring', () => {

  it('registers the twelve tools it documents', () => {
    expect(harness().tools.map((tool) => tool.name)).toEqual([
      'memory_status',
      'memory_read',
      'memory_search',
      'memory_write',
      'memory_promote',
      'memory_revise',
      'memory_help',
      'rule_status',
      'rule_read',
      'self_status',
      'persona_read',
      'persona_write',
    ])
  })



  it('renders the memory section from the fixture index', async () => {
    const { sections } = harness()
    const text = await settled(
      () => section(sections, 'workspace-memory'),
      (value) => value.includes('二、用户偏好'),
    )
    expect(text).toContain('已检测到 WorkBuddy 体系')
    expect(text).toContain('二、用户偏好')
  })

  it('lists conditional books as untriggered before any file is touched', async () => {
    const { sections } = harness()
    const text = await settled(
      () => section(sections, 'workspace-rules'),
      (value) => value.includes('尚未触发的条件册'),
    )
    expect(text).toContain('## 常驻册')
    expect(text).toContain('01-协作红线.md')
    expect(text).toContain('尚未触发的条件册')
    expect(text).not.toContain('### 10-服务端铁律.md')
  })
})

describe('the rules layer', () => {
  it('injects a conditional book once a matching file is touched', async () => {
    const harnessRef = harness()
    const before = await settled(
      () => section(harnessRef.sections, 'workspace-rules'),
      (value) => value.includes('尚未触发的条件册'),
    )
    expect(before).not.toContain('已触发的条件册')

    harnessRef.emit('tools/result', toolExecution({
      arguments: { file_path: join(WORKSPACE, 'server', 'Service.cs') },
      agent: AGENT,
    }), toolSuccess())

    const after = await settled(
      () => section(harnessRef.sections, 'workspace-rules'),
      (value) => value.includes('已触发的条件册'),
    )
    expect(after).toContain('已触发的条件册')
    expect(after).toContain('### 10-服务端铁律.md（触发：server/**/*.cs）')
    expect(after).toContain('改动任何 `.cs` 前必读本册。')
  })

  it('ignores a touch that matches no book', async () => {
    const harnessRef = harness()
    await settled(
      () => section(harnessRef.sections, 'workspace-rules'),
      (value) => value.includes('尚未触发的条件册'),
    )

    harnessRef.emit('tools/result', toolExecution({
      arguments: { file_path: join(WORKSPACE, 'README.md') },
      agent: AGENT,
    }), toolSuccess())
    await new Promise((resolve) => { setTimeout(resolve, 20) })

    expect(section(harnessRef.sections, 'workspace-rules')).not.toContain('已触发的条件册')
  })

  it('ignores a failed tool call', async () => {
    const harnessRef = harness()
    await settled(
      () => section(harnessRef.sections, 'workspace-rules'),
      (value) => value.includes('尚未触发的条件册'),
    )

    harnessRef.emit('tools/result', toolExecution({
      arguments: { file_path: join(WORKSPACE, 'server', 'Service.cs') },
      agent: AGENT,
    }), toolFailure())
    await new Promise((resolve) => { setTimeout(resolve, 20) })

    expect(section(harnessRef.sections, 'workspace-rules')).not.toContain('已触发的条件册')
  })

  it('returns a whole book through rule_read, and lists the alternatives when it misses', async () => {
    const { tools } = harness()
    const tool = tools.find((entry) => entry.name === 'rule_read')

    const found = await tool?.execute({ file: '10-服务端铁律.md' }) as { ok: boolean, text: string, kind: string }
    expect(found.ok).toBe(true)
    expect(found.kind).toBe('conditional')
    expect(found.text).toContain('改动任何 `.cs` 前必读本册。')

    const missed = await tool?.execute({ file: 'nope.md' }) as { ok: boolean, available: readonly string[] }
    expect(missed.ok).toBe(false)
    expect(missed.available).toContain('99-按需规则.md')
  })
})

describe('the memory tools', () => {
  it('reads the fixture index and searches it', async () => {
    const { tools } = harness()
    const read = tools.find((entry) => entry.name === 'memory_read')
    const index = await read?.execute({ layer: 'index' }) as { ok: boolean, text: string, exists: boolean }
    expect(index.ok).toBe(true)
    expect(index.exists).toBe(true)
    expect(index.text).toContain('二、用户偏好')

    const search = tools.find((entry) => entry.name === 'memory_search')
    const hits = await search?.execute({ query: '中文沟通' }) as { ok: boolean, totalHits: number }
    expect(hits.ok).toBe(true)
    expect(hits.totalHits).toBeGreaterThan(0)
  })

  it('refuses an entry that looks like a secret', async () => {
    const { tools } = harness()
    const write = tools.find((entry) => entry.name === 'memory_write')
    const verdict = await write?.execute({ content: 'api_key = sk-abcdef1234567890' }) as { ok: boolean, reasons: readonly string[] }
    expect(verdict.ok).toBe(false)
    expect(verdict.reasons.join(' ')).toContain('密钥')
  })
})

describe('project-level layer switches', () => {
  let workspace: string

  beforeEach(async () => {
    workspace = join(await mkdtemp(join(tmpdir(), 'dsh-layers-')), 'project')
    await mkdir(join(workspace, '.dsh'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dirname(workspace), { recursive: true, force: true })
  })

  /** Write the project switches for this test's workspace. */
  async function configure(text: string): Promise<void> {
    await writeFile(join(workspace, '.dsh', 'workspace.yml'), text, 'utf8')
  }

  /**
   * Force the workspace's switches to be read and cached by calling a tool.
   *
   * The tools await the asynchronous configuration probe, so letting one run to
   * completion is the deterministic way to know the cache is warm. A tool whose
   * own layer is refused still resolves the config first, so `rule_status` — which
   * reports the switches even when a broken file has stopped everything — is the
   * right trigger when the file is expected to be broken.
   */
  async function configured(harnessed: ReturnType<typeof harness>, toolName = 'memory_read'): Promise<void> {
    const tool = harnessed.tools.find((entry) => entry.name === toolName)
    await tool?.execute(toolName === 'rule_status' ? {} : { layer: 'index' })
  }

  it('turns the rules layer off: no section, no trigger, refused tools', async () => {
    const harnessed = harness(workspace)
    await configure('workspace-conventions:\n  rules: false\n')
    await configured(harnessed, 'rule_status')

    expect(section(harnessed.sections, 'workspace-rules')).toBe('')

    harnessed.emit('tools/result', toolExecution({
      arguments: { file_path: join(workspace, 'server', 'x.cs') },
      agent: { session: { header: { cwd: workspace } } },
    }), toolSuccess())
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(section(harnessed.sections, 'workspace-rules')).toBe('')

    const read = harnessed.tools.find((tool) => tool.name === 'rule_read')
    const refused = await read?.execute({ file: 'anything.md' }) as { ok: boolean, error: string }
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('rules 层在本工作区已禁用')
    expect(refused.error).toContain('.dsh/workspace.yml')
  })


  it('keeps every layer on when the file has no section for this plugin', async () => {
    const harnessed = harness(workspace)
    await configure('version: 1\nsome-other-plugin:\n  rules: false\n')
    await configured(harnessed, 'rule_status')

    const status = await harnessed.tools.find((tool) => tool.name === 'rule_status')?.execute({}) as {
      config: { layers: { memory: string, rules: boolean, skills: boolean, persona: boolean, inherit: Record<string, boolean>, memoryLayout: string } }
    }
    expect(status.config.layers).toEqual({
      memory: 'enabled',
      rules: true,
      skills: true,
      persona: true,
      inherit: { persona: true, memory: true, rules: true },
      memoryLayout: 'auto',
    })
  })

  it('memory read-only: no section, writes refused, reads still served', async () => {
    const harnessed = harness(workspace)
    await configure('workspace-conventions:\n  memory: read-only\n')
    await configured(harnessed)

    expect(section(harnessed.sections, 'workspace-memory')).toBe('')

    const write = harnessed.tools.find((tool) => tool.name === 'memory_write')
    const refused = await write?.execute({ content: '第二条跨会话仍有价值的结论。' }) as { ok: boolean, written: boolean, error: string }
    expect(refused.ok).toBe(false)
    expect(refused.written).toBe(false)
    expect(refused.error).toContain('只读')

    // Reading stays available, so a read-only workspace is not a blind one.
    const read = harnessed.tools.find((tool) => tool.name === 'memory_read')
    const status = await read?.execute({ layer: 'index' }) as { ok: boolean }
    expect(status.ok).toBe(true)
  })

  it('memory disabled: the read tools are refused too', async () => {
    const harnessed = harness(workspace)
    await configure('workspace-conventions:\n  memory: disabled\n')
    await configured(harnessed)

    const read = harnessed.tools.find((tool) => tool.name === 'memory_read')
    const refused = await read?.execute({ layer: 'index' }) as { ok: boolean, error: string }
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('memory 层在本工作区已禁用')
  })

  it('skills off: the provider publishes nothing for that workspace', async () => {
    const harnessed = harness(workspace)
    await configure('workspace-conventions:\n  skills: false\n')
    await configured(harnessed, 'rule_status')

    const provider = harnessed.skillProvider()
    expect(await provider?.list({ cwd: workspace })).toEqual([])
    // The fixture workspace keeps its skill, proving the switch is what emptied it.
    expect(await harnessed.skillProvider()?.list({ cwd: WORKSPACE })).toHaveLength(1)
  })

  it('revalidates the switches when a same-size edit changes only the content', async () => {
    const harnessed = harness(workspace)
    const before = 'workspace-conventions:\n  persona: false\n#aaaaaaaaa\n'
    const after = 'workspace-conventions:\n  persona: true\n#aaaaaaaaaa\n'
    expect(Buffer.byteLength(before)).toBe(Buffer.byteLength(after))
    await configure(before)
    await configured(harnessed, 'rule_status')
    const status = async (): Promise<{ config: { layers: { persona: boolean } } }> =>
      await harnessed.tools.find((tool) => tool.name === 'rule_status')?.execute({}) as {
        config: { layers: { persona: boolean } }
      }
    expect((await status()).config.layers.persona).toBe(false)

    // Rewrite through the host filesystem only; the row re-probes on its next
    // tool call from the size + `FsInfo.version` stamp. A stamp built from the
    // removed `mtimeMs` field stayed at `size:undefined` on the real host, so a
    // same-size edit never invalidated the cache.
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    await configure(after)
    expect((await status()).config.layers.persona).toBe(true)
  })

  it('reports a broken file through the refusal and fails the layers closed', async () => {
    const harnessed = harness(workspace)
    await configure('workspace-conventions:\n  memroy: false\n')
    await configured(harnessed, 'rule_status')

    // With every layer stopped, the refusal is the only place the reason can
    // appear, so it has to carry the offending key itself.
    const status = await harnessed.tools.find((tool) => tool.name === 'rule_status')?.execute({}) as {
      ok: boolean
      error: string
      configIssues: readonly string[]
    }
    expect(status.ok).toBe(false)
    expect(status.error).toContain('配置错误')
    expect(status.configIssues.join(' ')).toContain('memroy')
  })
})

describe('the global scope and the self layers', () => {
  let workspace: string
  let globalRoot: string

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-self-'))
    workspace = join(base, 'project')
    globalRoot = join(base, 'home')
    await mkdir(join(workspace, '.dsh'), { recursive: true })
    await mkdir(join(globalRoot, 'persona'), { recursive: true })
    await mkdir(join(globalRoot, 'memory'), { recursive: true })
    await mkdir(join(globalRoot, 'rules'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dirname(workspace), { recursive: true, force: true })
  })

  const put = async (path: string, text: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, 'utf8')
  }

  it('injects global persona fragments and lets the workspace shadow one by name', async () => {
    await put(join(globalRoot, 'persona', '01-identity.md'), '---\ntitle: 全局身份\n---\n\n你是全局人格。')
    await put(join(globalRoot, 'persona', '02-voice.md'), '---\ntitle: 语气\n---\n\n说话简洁。')
    const harnessed = harness(workspace, { globalRoot })
    const first = await settled(
      () => section(harnessed.sections, 'workspace-persona'),
      (value) => value.includes('你是全局人格。'),
    )
    expect(first).toContain('## 人格')
    expect(first).toContain('说话简洁。')

    // Writing through the tool refreshes the cache, which is exactly what a real
    // session does; a raw file write would legitimately stay invisible until the
    // next probe, and this test is about shadowing, not about watchers.
    const writeTool = harnessed.tools.find((tool) => tool.name === 'persona_write')
    await writeTool?.execute({ name: '01-identity', content: '---\ntitle: 项目身份\n---\n\n你是项目人格。' })

    const shadowed = await settled(
      () => section(harnessed.sections, 'workspace-persona'),
      (value) => value.includes('你是项目人格。'),
    )
    expect(shadowed).not.toContain('你是全局人格。')
    expect(shadowed).toContain('说话简洁。')
  })

  it('blocks the global persona when the workspace says inherit.persona: false', async () => {
    await put(join(globalRoot, 'persona', '01-identity.md'), '---\ntitle: 全局身份\n---\n\n你是全局人格。')
    await put(join(workspace, '.dsh', 'workspace.yml'), 'workspace-conventions:\n  inherit:\n    persona: false\n')
    const harnessed = harness(workspace, { globalRoot })
    await settled(() => section(harnessed.sections, 'workspace-memory'), (value) => value.length > 0)
    expect(section(harnessed.sections, 'workspace-persona')).toBe('')
  })


  it('injects the global memory index and blocks it under inherit.memory: false', async () => {
    await put(join(globalRoot, 'memory', 'MEMORY.md'), '# 全局\n\n## 硬约束\n\n- 跨工作区约定：所有项目用中文回复。\n')
    const harnessed = harness(workspace, { globalRoot })
    const text = await settled(
      () => section(harnessed.sections, 'global-memory'),
      (value) => value.includes('跨工作区约定'),
    )
    expect(text).toContain('全局记忆（跨工作区')
    expect(text).toContain('跨工作区约定')

    await writeFile(join(workspace, '.dsh', 'workspace.yml'), 'workspace-conventions:\n  inherit:\n    memory: false\n', 'utf8')
    const blocked = harness(workspace, { globalRoot })
    await settled(() => section(blocked.sections, 'workspace-memory'), (value) => value.length > 0)
    expect(section(blocked.sections, 'global-memory')).toBe('')
    const read = blocked.tools.find((tool) => tool.name === 'memory_read')
    const refused = await read?.execute({ layer: 'index', scope: 'global' }) as { ok: boolean, error: string }
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('屏蔽')
  })

  it('round-trips a persona fragment through persona_write and persona_read', async () => {
    const harnessed = harness(workspace, { globalRoot })
    const writeTool = harnessed.tools.find((tool) => tool.name === 'persona_write')
    const result = await writeTool?.execute({ name: '02-voice', content: '---\ntitle: 语气\n---\n\n回答先给结论。' }) as { ok: boolean }
    expect(result.ok).toBe(true)

    // The secret screen is shared with memory and cannot be forced.
    const secret = await writeTool?.execute({ name: '03-bad', content: 'api_key = sk-abcdef1234567890' }) as { ok: boolean, reasons: readonly string[] }
    expect(secret.ok).toBe(false)
    expect(secret.reasons.join(' ')).toContain('密钥')

    const read = harnessed.tools.find((tool) => tool.name === 'persona_read')
    const found = await read?.execute({ name: '02-voice' }) as { ok: boolean, body: string, title: string }
    expect(found.ok).toBe(true)
    expect(found.title).toBe('语气')
    expect(found.body).toContain('回答先给结论。')
  })

  it('reports both scopes through self_status', async () => {
    await put(join(globalRoot, 'memory', 'MEMORY.md'), '# 全局\n\n- 全局条目\n')
    await put(join(globalRoot, 'persona', '01-identity.md'), '---\ntitle: 全局身份\n---\n\n全局人格。')
    const harnessed = harness(workspace, { globalRoot })
    const status = await harnessed.tools.find((tool) => tool.name === 'self_status')?.execute({}) as {
      ok: boolean
      globalRoot: string
      layers: {
        persona: { global: { fragments: readonly { name: string }[] } }
        memory: { global: { bytes: number, entries: number } }
      }
    }
    expect(status.ok).toBe(true)
    expect(status.globalRoot).toContain('home')
    expect(status.layers.persona.global.fragments.map((f) => f.name)).toContain('01-identity')
    expect(status.layers.memory.global.bytes).toBeGreaterThan(0)
    expect(status.layers.memory.global.entries).toBeGreaterThan(0)
  })

  it('injects a global rule book and reads it through rule_read(scope: global)', async () => {
    await put(join(globalRoot, 'rules', '00-global.md'), '---\nalwaysApply: true\n---\n\n# 全局约定\n\n所有项目都遵守这一条。\n')
    const harnessed = harness(workspace, { globalRoot })
    const text = await settled(
      () => section(harnessed.sections, 'global-rules'),
      (value) => value.includes('所有项目都遵守这一条'),
    )
    expect(text).toContain('全局规则（跨工作区')
    expect(text).toContain('全局约定')

    const read = harnessed.tools.find((tool) => tool.name === 'rule_read')
    const found = await read?.execute({ file: '00-global.md', scope: 'global' }) as { ok: boolean, text: string }
    expect(found.ok).toBe(true)
    expect(found.text).toContain('所有项目都遵守这一条')
  })
})

describe('the 0.4.0-rc.1 runtime contracts', () => {
  it('warms a workspace from the `agent/created` payload when no initiator boundary is active', async () => {
    const createdAgent: FakeAgent = { session: { header: { cwd: WORKSPACE } } }
    // Outside an initiator boundary the row has no agent to read; the creation
    // announcement is what hands it one. The 0.4.0-rc.1 payload carries
    // `source` and an optional `signal` alongside `agent`.
    const harnessed = harness(WORKSPACE, { currentInitiator: () => undefined })
    const read = harnessed.tools.find((tool) => tool.name === 'memory_read')

    const before = await read?.execute({ layer: 'index' }) as { ok: boolean, error?: string }
    expect(before.ok).toBe(false)
    expect(before.error).toContain('无法确定当前会话的工作区')

    harnessed.emit('agent/created', {
      agent: createdAgent,
      source: 'startup',
      signal: new AbortController().signal,
    })

    const after = await read?.execute({ layer: 'index' }) as { ok: boolean, text?: string }
    expect(after.ok).toBe(true)
    expect(after.text).toContain('二、用户偏好')
  })
})

describe('global writes through the 0.4.0-rc.1 sandbox escalation seam', () => {
  let workspace: string
  let globalRoot: string
  let memoryPath: string

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-sandbox-'))
    workspace = join(base, 'project')
    globalRoot = join(base, 'home')
    memoryPath = join(globalRoot, 'memory', 'MEMORY.md')
    await mkdir(join(workspace, '.dsh'), { recursive: true })
    await mkdir(join(globalRoot, 'memory'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dirname(workspace), { recursive: true, force: true })
  })

  const globalArgs = (extra: Record<string, unknown> = {}) => ({
    scope: 'global',
    kind: 'preference',
    content: '用户偏好：回答先给结论，再给理由。',
    ...extra,
  })

  const execution = () => ({
    agent: { session: { header: { cwd: workspace } } },
    callId: 'call-1',
    signal: new AbortController().signal,
  })

  it('refuses without escalation under read-only, then passes the approved mode to fs.writeText', async () => {
    const harnessed = harness(workspace, {
      globalRoot,
      policy: { mode: 'read-only', workspaceRoot: workspace },
      approval: async () => 'allowed-once',
    })
    const write = harnessed.tools.find((tool) => tool.name === 'memory_write')
    const exec = execution()

    const denied = await write?.execute(globalArgs(), exec) as { ok: boolean, written: boolean, error: string }
    expect(denied.ok).toBe(false)
    expect(denied.written).toBe(false)
    expect(denied.error).toContain('写不到全局记忆文件')
    expect(harnessed.approvalRequests).toHaveLength(0)
    expect(harnessed.writes).toHaveLength(0)
    expect(existsSync(memoryPath)).toBe(false)

    const allowed = await write?.execute(globalArgs({
      sandbox_permissions: 'danger-full-access',
      justification: '写入跨工作区长期偏好',
    }), exec) as { ok: boolean, written: boolean }
    expect(allowed.ok).toBe(true)
    expect(allowed.written).toBe(true)

    // `approveEscalation` asked exactly once, naming this tool and target mode.
    expect(harnessed.approvalRequests).toHaveLength(1)
    expect(harnessed.approvalRequests[0]).toMatchObject({
      toolName: 'memory_write',
      reason: expect.stringContaining('escalate sandbox to danger-full-access'),
    })
    // The widened mode is per-call: it reached fs.writeText and did not alter
    // the standing policy the next call resolves.
    expect(harnessed.writes).toHaveLength(1)
    expect(harnessed.writes[0]?.policy).toMatchObject({ mode: 'danger-full-access', workspaceRoot: workspace })
    expect(await readFile(memoryPath, 'utf8')).toContain('用户偏好：回答先给结论，再给理由。')
  })

  it('writes nothing when the escalation is rejected', async () => {
    const harnessed = harness(workspace, {
      globalRoot,
      policy: { mode: 'read-only', workspaceRoot: workspace },
      approval: async () => 'rejected',
    })
    const write = harnessed.tools.find((tool) => tool.name === 'memory_write')

    await expect(write?.execute(globalArgs({
      sandbox_permissions: 'danger-full-access',
      justification: '写入跨工作区长期偏好',
    }), execution())).rejects.toThrow(/rejected/)

    expect(harnessed.approvalRequests).toHaveLength(1)
    expect(harnessed.writes).toHaveLength(0)
    expect(existsSync(memoryPath)).toBe(false)
  })

  it('rejects a half-specified escalation before asking anyone', async () => {
    const harnessed = harness(workspace, {
      globalRoot,
      policy: { mode: 'read-only', workspaceRoot: workspace },
      approval: async () => 'allowed-once',
    })
    const write = harnessed.tools.find((tool) => tool.name === 'memory_write')

    await expect(write?.execute(globalArgs({
      sandbox_permissions: 'danger-full-access',
    }), execution())).rejects.toThrow(/requires a justification/)

    expect(harnessed.approvalRequests).toHaveLength(0)
    expect(harnessed.writes).toHaveLength(0)
  })
})
