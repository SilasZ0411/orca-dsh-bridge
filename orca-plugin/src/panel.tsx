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
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { DshBridgeStatus, DshLaunchResult, DshSmokeTestResult } from './protocol'

const statusAtom = atom<DshBridgeStatus | null>(null)
const busyAtom = atom<boolean>(false)
const promptAtom = atom<string>('')
const feedbackAtom = atom<{ tone: 'success' | 'danger' | 'neutral'; text: string } | null>(null)

async function refreshStatus(): Promise<void> {
  set(busyAtom, true)
  try {
    const next = await plugin.request('dsh.refresh')
    set(statusAtom, next)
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

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('dsh.statusChanged', (next) => {
      set(statusAtom, next)
    })
  )
  void plugin.request('dsh.status').then((initial) => {
    set(statusAtom, initial)
  })
}

export default function Panel() {
  const status = read(statusAtom)
  const busy = read(busyAtom)
  const feedback = read(feedbackAtom)
  const prompt = read(promptAtom)

  if (!status) {
    return (
      <Stack gap="md">
        <Heading level={2}>DSH Native Bridge</Heading>
        <Spinner label="Loading DeepSeek Harness profile status" />
      </Stack>
    )
  }

  const ready = Boolean(status.activeProfile && status.launcher.version)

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

      <Card
        title={`Model Providers (${status.providers.length})`}
        description="Metadata only (API keys are never read or displayed)."
      >
        {status.providers.length === 0 ? (
          <Text muted size="xs">
            Using built-in DeepSeek providers. Configure custom providers in DSH cordis.patch.yml.
          </Text>
        ) : (
          <List label="Configured model providers">
            {status.providers.map((provider) => (
              <ListItem
                key={provider.id}
                icon="cloud"
                title={provider.id}
                description={`${provider.modelCount} models · ${provider.baseHost}`}
              />
            ))}
          </List>
        )}
      </Card>

      <Separator />

      <Callout tone="accent" title="One-Time Orca Native Chat Binding" icon="settings">
        <Stack gap="xs">
          <Text size="xs">
            Open Orca Settings → Agents → Goose → Custom Command and point it to:
          </Text>
          <Code block>{status.launcher.displayPath}</Code>
        </Stack>
      </Callout>
    </Stack>
  )
}
