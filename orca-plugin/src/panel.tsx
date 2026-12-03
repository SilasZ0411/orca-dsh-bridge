import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  Heading,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type {
  DshBridgeStatus,
  DshDefaultSelection,
  DshLaunchResult,
  DshLaunchSlot,
  DshModelEntry,
  DshSavePrefsInput,
  DshSmokeTestResult
} from './protocol'

const statusAtom = atom<DshBridgeStatus | null>(null)
const busyAtom = atom<boolean>(false)
const promptAtom = atom<string>('')
const selectedProviderAtom = atom<string>('')
const selectedModelAtom = atom<string>('')
const selectedEffortAtom = atom<string>('')
const feedbackAtom = atom<{ tone: 'success' | 'danger' | 'neutral'; text: string } | null>(null)

const EFFORT_LABELS: Record<string, string> = {
  off: 'Off (关闭)',
  none: 'None (无)',
  minimal: 'Minimal (极简)',
  low: 'Low (低)',
  medium: 'Medium (中)',
  high: 'High (高)',
  xhigh: 'XHigh (极高)',
  max: 'Max (最高)'
}

function formatEffortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort
}

function pickDefaultEffort(
  model: DshModelEntry | undefined,
  savedSelection: DshDefaultSelection | null | undefined,
  providerId: string
): string {
  const efforts = model?.efforts ?? []
  if (efforts.length === 0) return ''
  if (
    savedSelection?.provider === providerId &&
    savedSelection.model === model?.id &&
    savedSelection.reasoningEffort &&
    efforts.includes(savedSelection.reasoningEffort)
  ) {
    return savedSelection.reasoningEffort
  }
  if (model?.defaultEffort && efforts.includes(model.defaultEffort)) {
    return model.defaultEffort
  }
  if (efforts.includes('high')) return 'high'
  if (efforts.includes('medium')) return 'medium'
  return efforts[0] ?? ''
}

function syncSelectionFromStatus(status: DshBridgeStatus, preserveCurrent: boolean): void {
  const catalog = status.providerCatalog
  if (catalog.length === 0) {
    set(selectedProviderAtom, '')
    set(selectedModelAtom, '')
    set(selectedEffortAtom, '')
    return
  }

  const currentProv = read(selectedProviderAtom)
  const currentModel = read(selectedModelAtom)
  const currentEffort = read(selectedEffortAtom)
  const saved = status.prefs.defaultSelection

  const nextProviderId =
    preserveCurrent && catalog.some((p) => p.id === currentProv)
      ? currentProv
      : saved && catalog.some((p) => p.id === saved.provider)
        ? saved.provider
        : catalog[0].id

  const provider = catalog.find((p) => p.id === nextProviderId) ?? catalog[0]
  const nextModelId =
    preserveCurrent && provider.models.some((m) => m.id === currentModel)
      ? currentModel
      : saved?.provider === provider.id && provider.models.some((m) => m.id === saved.model)
        ? saved.model
        : (provider.models[0]?.id ?? '')

  const model = provider.models.find((m) => m.id === nextModelId)
  const efforts = model?.efforts ?? []
  const nextEffort =
    preserveCurrent && currentEffort && efforts.includes(currentEffort)
      ? currentEffort
      : pickDefaultEffort(model, saved, provider.id)

  set(selectedProviderAtom, provider.id)
  set(selectedModelAtom, nextModelId)
  set(selectedEffortAtom, nextEffort)
}

function handleProviderChange(providerId: string): void {
  const status = read(statusAtom)
  const provider = status?.providerCatalog.find((p) => p.id === providerId)
  const saved = status?.prefs.defaultSelection
  const nextModelId =
    saved?.provider === providerId && provider?.models.some((m) => m.id === saved.model)
      ? saved.model
      : (provider?.models[0]?.id ?? '')
  const model = provider?.models.find((m) => m.id === nextModelId)

  set(selectedProviderAtom, providerId)
  set(selectedModelAtom, nextModelId)
  set(selectedEffortAtom, pickDefaultEffort(model, saved, providerId))
}

function handleModelChange(modelId: string): void {
  const status = read(statusAtom)
  const providerId = read(selectedProviderAtom) || status?.providerCatalog[0]?.id || ''
  const provider = status?.providerCatalog.find((p) => p.id === providerId)
  const model = provider?.models.find((m) => m.id === modelId)

  set(selectedModelAtom, modelId)
  set(selectedEffortAtom, pickDefaultEffort(model, status?.prefs.defaultSelection, providerId))
}

async function savePrefs(input: DshSavePrefsInput, successText: string): Promise<void> {
  set(busyAtom, true)
  try {
    const next = await plugin.request('dsh.savePrefs', input)
    set(statusAtom, next)
    syncSelectionFromStatus(next, true)
    set(feedbackAtom, { tone: 'success', text: successText })
  } catch (error) {
    set(feedbackAtom, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAtom, false)
  }
}

async function refreshStatus(): Promise<void> {
  set(busyAtom, true)
  try {
    const next = await plugin.request('dsh.refresh')
    set(statusAtom, next)
    syncSelectionFromStatus(next, true)
    set(feedbackAtom, { tone: 'neutral', text: 'Profile and bridge status refreshed.' })
  } catch (error) {
    set(feedbackAtom, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAtom, false)
  }
}

async function runSmokeTest(): Promise<void> {
  set(busyAtom, true)
  try {
    const res: DshSmokeTestResult = await plugin.request('dsh.smokeTest')
    set(feedbackAtom, { tone: res.ok ? 'success' : 'danger', text: res.message })
    const current = read(statusAtom)
    if (current) {
      set(statusAtom, { ...current, lastSmokeTest: res })
    }
  } catch (error) {
    set(feedbackAtom, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAtom, false)
  }
}

async function launchChat(): Promise<void> {
  set(busyAtom, true)
  try {
    const prompt = read(promptAtom).trim()
    const res: DshLaunchResult = await plugin.request(
      'dsh.launchChat',
      prompt ? { prompt } : undefined
    )
    if (res.launched) {
      set(promptAtom, '')
      set(feedbackAtom, {
        tone: 'success',
        text: `Launched DSH Native Chat (${res.terminalId ?? 'active workspace'}).`
      })
    } else {
      set(feedbackAtom, {
        tone: 'danger',
        text: res.error ?? 'Failed to launch DSH Native Chat.'
      })
    }
  } catch (error) {
    set(feedbackAtom, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAtom, false)
  }
}

async function launchWithSelection(
  providerId: string,
  modelId: string,
  effort: string
): Promise<void> {
  set(busyAtom, true)
  try {
    const next = await plugin.request('dsh.savePrefs', {
      defaultSelection: {
        provider: providerId,
        model: modelId,
        ...(effort ? { reasoningEffort: effort } : {})
      }
    })
    set(statusAtom, next)
    syncSelectionFromStatus(next, true)

    const prompt = read(promptAtom).trim()
    const res: DshLaunchResult = await plugin.request(
      'dsh.launchChat',
      prompt ? { prompt } : undefined
    )
    if (res.launched) {
      set(promptAtom, '')
      set(feedbackAtom, {
        tone: 'success',
        text: `已按 ${providerId} / ${modelId}${effort ? ` (${effort})` : ''} 启动新对话 (${res.terminalId ?? 'active workspace'}).`
      })
    } else {
      set(feedbackAtom, {
        tone: 'danger',
        text: res.error ?? 'Failed to launch DSH Native Chat.'
      })
    }
  } catch (error) {
    set(feedbackAtom, {
      tone: 'danger',
      text: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busyAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('dsh.statusChanged', (next) => {
      set(statusAtom, next)
      syncSelectionFromStatus(next, true)
    })
  )
  void plugin.request('dsh.status').then((initial) => {
    set(statusAtom, initial)
    syncSelectionFromStatus(initial, false)
  })
}

export default function Panel() {
  const status = read(statusAtom)
  const busy = read(busyAtom)
  const feedback = read(feedbackAtom)
  const prompt = read(promptAtom)
  const selectedProvider = read(selectedProviderAtom)
  const selectedModel = read(selectedModelAtom)
  const selectedEffort = read(selectedEffortAtom)

  if (!status) {
    return (
      <Stack gap="md">
        <Heading level={2}>DSH Native Bridge</Heading>
        <Spinner label="Loading DeepSeek Harness profile status" />
      </Stack>
    )
  }

  const ready = Boolean(status.activeProfile && status.launcher.version)
  const catalog = status.providerCatalog
  const activeProvider = catalog.find((p) => p.id === selectedProvider) ?? catalog[0] ?? null
  const activeModel =
    activeProvider?.models.find((m) => m.id === selectedModel) ?? activeProvider?.models[0] ?? null
  const activeEfforts = activeModel?.efforts ?? []
  const activeEffort =
    (selectedEffort && activeEfforts.includes(selectedEffort) ? selectedEffort : null) ??
    pickDefaultEffort(activeModel ?? undefined, status.prefs.defaultSelection, activeProvider?.id ?? '')

  const visibleFilter = status.prefs.visibleProviders
  const visibleLabels = visibleFilter
    ? visibleFilter
        .map((id) => catalog.find((p) => p.id === id)?.label ?? id)
        .join('、')
    : null

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>DSH Native Bridge</Heading>
        <Badge tone={ready ? 'success' : 'warning'}>{ready ? 'Ready' : 'Setup Needed'}</Badge>
      </Row>

      <Row gap="xs" wrap>
        <Button icon="rocket" disabled={busy} onPress={launchChat}>
          Launch DSH Chat
        </Button>
        <Button variant="outline" icon="check" disabled={busy} onPress={runSmokeTest}>
          Smoke Test
        </Button>
        <Button variant="ghost" icon="refresh" disabled={busy} onPress={refreshStatus}>
          Refresh
        </Button>
      </Row>

      {feedback ? (
        <Callout tone={feedback.tone} title={feedback.tone === 'danger' ? 'Error' : 'Status'}>
          <Text size="xs">{feedback.text}</Text>
        </Callout>
      ) : null}

      <Input
        label="Quick launch prompt (optional)"
        placeholder="Send an initial prompt directly to DSH..."
        value={prompt}
        disabled={busy}
        onChange={(value) => set(promptAtom, value)}
        onSubmit={() => void launchChat()}
      />

      <Card
        title="供应商 → 模型二级选择"
        description="先选 DSH 供应商，再选该供应商的模型与推理强度；也可控制原生下拉菜单只显示指定供应商。"
      >
        {catalog.length === 0 ? (
          <EmptyState
            title="未发现模型供应商"
            description="请确认本机 DSH Profile 后点击 Refresh。"
            icon="cloud"
          />
        ) : (
          <Stack gap="sm">
            <Select
              label="原生对话槽位 (Orca Slot)"
              value={status.prefs.launchSlot}
              disabled={busy}
              options={[
                { value: 'kilo', label: 'Kilocode（推荐：原生下拉框全模型可选推理强度）' },
                { value: 'goose', label: 'Goose（兼容模式）' }
              ]}
              onChange={(value) => {
                const slot: DshLaunchSlot = value === 'kilo' ? 'kilo' : 'goose'
                void savePrefs(
                  { launchSlot: slot },
                  slot === 'kilo'
                    ? '已将启动槽位切换为 Kilocode：请确保 Orca Settings → Agents → Kilocode → Custom Command 也指向启动器路径，即可在原生下拉框直接为所有模型选推理强度'
                    : '已将启动槽位切换为 Goose（兼容模式）'
                )
              }}
            />

            <Row justify="between" align="center" wrap>
              <Text size="xs" muted>
                当前原生菜单：{visibleLabels ? `仅显示 ${visibleLabels}` : '全部供应商'}
              </Text>
              <Badge tone={visibleLabels ? 'accent' : 'neutral'}>
                {visibleLabels ? '已过滤' : `${catalog.length} 个供应商`}
              </Badge>
            </Row>

            <Select
              label="供应商 (Provider)"
              value={activeProvider?.id ?? ''}
              disabled={busy}
              options={catalog.map((provider) => ({
                value: provider.id,
                label: `${provider.label} (${provider.models.length} models · ${provider.baseHost})`
              }))}
              onChange={handleProviderChange}
            />

            <Select
              label="模型 (Model)"
              value={activeModel?.id ?? ''}
              disabled={busy || !activeProvider || activeProvider.models.length === 0}
              options={
                activeProvider && activeProvider.models.length > 0
                  ? activeProvider.models.map((model) => ({
                      value: model.id,
                      label:
                        model.name !== model.id ? `${model.name} (${model.id})` : model.name
                    }))
                  : [{ value: '', label: '该供应商暂无模型' }]
              }
              onChange={handleModelChange}
            />

            {activeEfforts.length > 1 ? (
              <Select
                label="推理强度 (Reasoning Effort)"
                value={activeEffort}
                disabled={busy}
                options={activeEfforts.map((effort) => ({
                  value: effort,
                  label: formatEffortLabel(effort)
                }))}
                onChange={(value) => set(selectedEffortAtom, value)}
              />
            ) : (
              <Text size="xs" muted>
                推理强度：
                {activeEfforts.length === 1
                  ? `${formatEffortLabel(activeEfforts[0])}（该模型在 DSH 配置中仅定义单档）`
                  : '该模型不支持可调推理强度'}
              </Text>
            )}

            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="filter"
                disabled={busy || !activeProvider}
                onPress={() => {
                  if (!activeProvider) return
                  void savePrefs(
                    { visibleProviders: [activeProvider.id] },
                    `原生模型菜单已切换为仅显示：${activeProvider.label}，并已触发 Orca 目录缓存刷新（重新打开模型下拉框或新建对话后约 15–20 秒自动生效）`
                  )
                }}
              >
                仅原生显示此供应商
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy || !visibleFilter}
                onPress={() =>
                  void savePrefs(
                    { visibleProviders: null },
                    '原生模型菜单已恢复显示全部供应商，并已触发 Orca 目录缓存刷新（重新打开模型下拉框或新建对话后约 15–20 秒自动生效）'
                  )
                }
              >
                原生显示全部
              </Button>
            </Row>

            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="check"
                disabled={busy || !activeProvider || !activeModel}
                onPress={() => {
                  if (!activeProvider || !activeModel) return
                  void savePrefs(
                    {
                      defaultSelection: {
                        provider: activeProvider.id,
                        model: activeModel.id,
                        ...(activeEffort ? { reasoningEffort: activeEffort } : {})
                      }
                    },
                    `已将新会话默认模型设为 ${activeProvider.label} / ${activeModel.id}${activeEffort ? ` (${activeEffort})` : ''}`
                  )
                }}
              >
                设为默认模型
              </Button>
              <Button
                size="xs"
                icon="rocket"
                disabled={busy || !activeProvider || !activeModel}
                onPress={() => {
                  if (!activeProvider || !activeModel) return
                  void launchWithSelection(activeProvider.id, activeModel.id, activeEffort)
                }}
              >
                用此配置打开对话
              </Button>
            </Row>

            <Text size="xs" muted>
              提示：若 Orca 在已有或新建标签页里记住了上次选择的模型，在 Native Chat 模型框点选目标模型后，下方即可实时显示并切换该模型支持的多档推理强度。
            </Text>
          </Stack>
        )}
      </Card>

      <Card
        title="Active DSH Profile"
        description="Full profile & plugins inherited directly over ACP."
      >
        <KeyValue
          items={[
            {
              label: 'Profile',
              value: status.activeProfile ?? 'Not detected',
              tone: status.activeProfile ? 'success' : 'warning'
            },
            { label: 'Agent Preset', value: status.agentPreset, code: true },
            { label: 'Default Model', value: status.defaultModel, code: true },
            { label: 'Permissions', value: status.permissionPreset, code: true },
            {
              label: 'ACP Launcher',
              value: status.launcher.version
                ? `v${status.launcher.version} (${status.launcher.displayPath})`
                : 'Not verified',
              tone: status.launcher.version ? 'success' : 'warning'
            },
            { label: 'Workspace', value: status.workspaceName ?? 'None focused' }
          ]}
        />
      </Card>

      <Card
        title={`Installed DSH Plugins (${status.installedPlugins.length})`}
        description="Plugins installed in your DSH profile remain active inside Orca."
      >
        {status.installedPlugins.length === 0 ? (
          <EmptyState
            title="No custom DSH plugins"
            description="Install plugins via DSH and click Refresh to see them here."
            icon="package"
          />
        ) : (
          <List label="Installed DSH plugins">
            {status.installedPlugins.map((entry) => (
              <ListItem
                key={entry.name}
                icon="puzzle"
                title={entry.name}
                description={entry.version}
              />
            ))}
          </List>
        )}
      </Card>

      <Separator />

      <Callout tone="accent" title="One-Time Orca Native Chat Binding" icon="settings">
        <Stack gap="xs">
          <Text size="xs">
            {status.prefs.launchSlot === 'kilo'
              ? 'Open Orca Settings → Agents → Kilocode → Custom Command and point it to:'
              : 'Open Orca Settings → Agents → Goose → Custom Command (建议切换到 Kilocode 槽位以在原生下拉框为所有模型选择推理强度) and point it to:'}
          </Text>
          <Code block>{status.launcher.displayPath}</Code>
        </Stack>
      </Callout>
    </Stack>
  )
}
