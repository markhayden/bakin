/**
 * Connected apps, on Settings → Integrations & Keys.
 *
 * Apps on this Mac that connected themselves to Bakin (an app writes the
 * connection from its own settings and removes it there too). Each row shows
 * the app's state and one switch per agent: an agent gets the app's tools and
 * skill only while its switch is on. Bakin's copy never names a particular
 * app; everything shown comes from the connection itself.
 *
 * Pattern: storybook/public/lists/list-rows.stories.tsx — separated rows, as
 * the "Known integrations" rows beside it, composed with
 * feedback/status-badge.stories.tsx — CanonicalUsage and
 * primitives/switch.stories.tsx — a Switch in a horizontal Field, for a
 * setting that takes effect at once.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { usePluginEvent } from '@makinbakin/sdk/hooks'
import { Inline, Stack } from '@makinbakin/sdk/layout'
import { ListRow, ListRows, StatusBadge, type StatusTone } from '@makinbakin/sdk/patterns'
import { Alert, AlertDescription, Button, Field, FieldLabel, Skeleton, Switch, Text, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@makinbakin/sdk/ui'
import { OPERATOR_DECLARATION_HEADERS } from '@makinbakin/sdk/utils'

interface ConnectionRow {
  name: string
  url?: string
  state: 'connected' | 'not_answering' | 'refused' | 'unusable'
  message?: string
  toolCount: number
  leftOut: Array<{ name: string; reason: string }>
  seenAt?: string
  agents: string[]
  skillNotes: Array<{ agentId: string; reason: 'not_placed_by_bakin' | 'edited' }>
}

interface AgentRow {
  id: string
  name: string
  role?: string
  main: boolean
}

interface Snapshot {
  connections: ConnectionRow[]
  agents: AgentRow[]
}

const BADGES: Record<ConnectionRow['state'], { label: string; tone: StatusTone }> = {
  connected: { label: 'Connected', tone: 'success' },
  not_answering: { label: 'Not answering', tone: 'attention' },
  refused: { label: 'Refused', tone: 'danger' },
  unusable: { label: 'Can\'t be used', tone: 'neutral' },
}

function displayName(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1)
}

function toolsPhrase(count: number): string {
  return count === 1 ? '1 tool' : `${count} tools`
}

/** " last seen 2 hours ago", or nothing when the app has never answered. */
function lastSeen(seenAt: string | undefined, now: number = Date.now()): string {
  const then = seenAt ? Date.parse(seenAt) : Number.NaN
  if (Number.isNaN(then)) return ''
  const minutes = Math.max(0, Math.floor((now - then) / 60_000))
  const count = (n: number, unit: string) => ` last seen ${n} ${unit}${n === 1 ? '' : 's'} ago`
  if (minutes < 1) return ' last seen just now'
  if (minutes < 60) return count(minutes, 'minute')
  if (minutes < 60 * 24) return count(Math.floor(minutes / 60), 'hour')
  return count(Math.floor(minutes / (60 * 24)), 'day')
}

function detail(row: ConnectionRow): string {
  if (row.state === 'connected') return `${toolsPhrase(row.toolCount)} from ${row.url}.`
  if (row.state === 'not_answering') {
    return `Nothing is answering at ${row.url}. Bakin opens the app when an agent next needs it, if the app said where it is. `
      + (row.toolCount > 0 ? `Agents keep the ${toolsPhrase(row.toolCount)}${lastSeen(row.seenAt)}.` : 'It has not given its tools yet.')
  }
  if (row.state === 'refused') {
    return row.toolCount > 0
      ? `Agents keep the ${toolsPhrase(row.toolCount)}${lastSeen(row.seenAt)}, and their calls fail with this message until the app answers again.`
      : 'It has not given its tools yet.'
  }
  return row.message ?? 'Bakin can\'t use this connection.'
}

async function readSnapshot(res: Response): Promise<Snapshot> {
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string } | null
    throw new Error(body?.error ?? `Connected apps could not be loaded (${res.status}).`)
  }
  const body = await res.json() as Partial<Snapshot>
  return { connections: Array.isArray(body.connections) ? body.connections : [], agents: Array.isArray(body.agents) ? body.agents : [] }
}

export function ConnectedAppsSection() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  // Each request takes a number; an answer is shown only if nothing was asked after it, so a slow read can never
  // put an older picture over a switch just saved.
  const asked = useRef(0)
  const show = useCallback(async (request: Promise<Response>) => {
    const mine = ++asked.current
    const next = await readSnapshot(await request)
    if (mine === asked.current) setSnapshot(next)
  }, [])

  const load = useCallback(async (check = false) => {
    try {
      await show(fetch(check ? '/api/connections/check' : '/api/connections', {
        method: check ? 'POST' : 'GET',
        signal: AbortSignal.timeout(15_000),
      }))
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Connected apps could not be loaded.')
    }
  }, [show])

  // Show what Bakin already knows at once, then ask each app again.
  useEffect(() => { void load().then(() => load(true)) }, [load])
  usePluginEvent('connections.changed', () => { void load() })
  // An agent added, renamed or removed changes the list of switches.
  usePluginEvent('team.agent_changed', () => { void load() })

  const flip = async (connection: string, agent: AgentRow, on: boolean) => {
    const id = `${connection}:${agent.id}`
    if (busy) return
    setBusy(id)
    setSaveError(null)
    try {
      await show(fetch(`/api/connections/${encodeURIComponent(connection)}/agents`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...OPERATOR_DECLARATION_HEADERS },
        body: JSON.stringify({ agentId: agent.id, on }),
      }))
    } catch (err) {
      // The switch shows what is stored, so a failed save leaves it where it was.
      setSaveError(`${displayName(connection)} was not changed for ${agent.name}: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Stack gap="dense" className="pt-bakin-4">
      <Text as="h3" weight="medium">Connected apps</Text>
      <Text size="meta" tone="muted" as="p">
        Apps on this Mac that give your agents tools. An app connects itself from its own settings, and
        disconnects there too. Choose which agents get its tools.
      </Text>
      {saveError && (
        <Alert tone="danger">
          <AlertDescription>{saveError}</AlertDescription>
        </Alert>
      )}
      {loadError && !snapshot && (
        <Alert tone="danger">
          <AlertDescription>{loadError}</AlertDescription>
          <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button>
        </Alert>
      )}
      {!snapshot && !loadError && (
        <div aria-busy="true" aria-label="Loading connected apps">
          <Skeleton className="h-bakin-8 w-full" />
        </div>
      )}
      {snapshot && (
        <ListRows aria-label="Connected apps" variant="separated">
          {snapshot.connections.length === 0 && (
            <ListRow>
              <Text as="span" weight="medium">No apps connected</Text>
              <Text size="meta" tone="muted" as="p">
                Open the app you want to connect, find its connections, and choose Connect beside Bakin.
                It appears here within a few seconds.
              </Text>
            </ListRow>
          )}
          {snapshot.connections.map(row => {
            const badge = BADGES[row.state]
            return (
              <ListRow key={row.name}>
                <Inline align="center" justify="between">
                  <Text as="span" weight="medium">{displayName(row.name)}</Text>
                  <StatusBadge size="xs" tone={badge.tone} variant="solid">{badge.label}</StatusBadge>
                </Inline>
                {row.state === 'refused' && row.message && (
                  <Text size="meta" as="p">The app answered: “{row.message}”</Text>
                )}
                <Text size="meta" tone="muted" as="p">{detail(row)}</Text>
                {row.leftOut.length > 0 && (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger render={<Button variant="link" size="xs" />}>
                        {row.leftOut.length === 1 ? '1 tool left out' : `${row.leftOut.length} tools left out`}
                      </TooltipTrigger>
                      <TooltipContent>
                        {row.leftOut.map(tool => <p key={tool.name}>{tool.name}: {tool.reason}</p>)}
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                )}
                {row.skillNotes.map(note => (
                  <Text key={`${note.agentId}:${note.reason}`} size="meta" tone="muted" as="p">
                    {snapshot.agents.find(a => a.id === note.agentId)?.name ?? note.agentId}
                    {note.reason === 'edited'
                      ? ' has an edited copy of this app\'s skill. Bakin leaves it as it is.'
                      : ' already has a skill with this app\'s name. Bakin leaves it as it is.'}
                  </Text>
                ))}
                {row.state !== 'unusable' && (
                  <Stack gap="dense" role="group" aria-label={`Agents with ${displayName(row.name)}'s tools`}>
                    <Text size="meta" weight="medium" as="p">Agents with these tools</Text>
                    {snapshot.agents.map(agent => (
                      <Field key={agent.id} orientation="horizontal" name={`${row.name}-${agent.id}`}>
                        <Switch
                          checked={row.agents.includes(agent.id)}
                          disabled={busy !== null}
                          onCheckedChange={on => void flip(row.name, agent, on)}
                        />
                        <FieldLabel>
                          {agent.name}
                          {agent.role && <>{' '}<Text as="span" size="meta" tone="muted" weight="regular">{agent.role}</Text></>}
                        </FieldLabel>
                      </Field>
                    ))}
                  </Stack>
                )}
              </ListRow>
            )
          })}
        </ListRows>
      )}
    </Stack>
  )
}
