// @vitest-environment jsdom

/**
 * The Connected apps section of Settings → Integrations & Keys, in each state
 * of the design (criteria 4, 5, 16), over fixtures.
 */
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { act } from 'react'
import { actRender } from '../rtl-settle'
import { emitPluginEvent } from '@makinbakin/sdk/hooks'
import { ConnectedAppsSection } from '../../src/components/connected-apps-section'

const AGENTS = [
  { id: 'main', name: 'Basil', role: 'Main agent', main: true },
  { id: 'patch', name: 'Patch', role: 'Engineer', main: false },
]
const CONNECTED = {
  name: 'cubbyhole', url: 'http://127.0.0.1:47821/mcp', state: 'connected', toolCount: 39, leftOut: [],
  seenAt: new Date().toISOString(), agents: ['main'], skillNotes: [],
}
type Row = Record<string, unknown>
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response

interface Calls { puts: Array<{ url: string; body: unknown; headers: Record<string, string> }>; checks: number; gets: number }

/** Serves `rows`; a PUT applies the switch unless `failPut` is set. */
function serve(rows: Row[], opts: { failPut?: boolean; hold?: Promise<void> } = {}): Calls {
  const calls: Calls = { puts: [], checks: 0, gets: 0 }
  let current = rows
  spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (opts.hold) await opts.hold
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { agentId: string; on: boolean }
      calls.puts.push({ url, body, headers: init.headers as Record<string, string> })
      if (opts.failPut) return json({ ok: false, error: 'Operator declaration required' }, 403)
      current = current.map((row) => ({
        ...row,
        agents: body.on ? [...(row.agents as string[]), body.agentId] : (row.agents as string[]).filter((id) => id !== body.agentId),
      }))
    } else if (init?.method === 'POST') calls.checks += 1
    else calls.gets += 1
    return json({ connections: current, agents: AGENTS })
  }) as typeof fetch)
  return calls
}
const section = () => screen.getByRole('list', { name: 'Connected apps' })
const settled = () => waitFor(() => section())

afterEach(() => { mock.restore() })

describe('ConnectedAppsSection', () => {
  it('connected: the app, its tools and address, and a switch per agent, main agent first', async () => {
    const calls = serve([CONNECTED])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()

    expect(within(section()).getByText('Cubbyhole')).toBeTruthy()
    expect(within(section()).getByText('Connected')).toBeTruthy()
    expect(within(section()).getByText('39 tools from http://127.0.0.1:47821/mcp.')).toBeTruthy()
    const switches = within(section()).getAllByRole('switch')
    expect(switches.map((s) => s.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    expect(within(section()).getByText('Basil')).toBeTruthy()
    expect(within(section()).getByText('Engineer')).toBeTruthy()
    // It showed what Bakin knew, then asked each app again.
    await waitFor(() => expect(calls.checks).toBe(1))
  })

  it('a switch calls the write as the operator, and shows the stored result', async () => {
    const calls = serve([CONNECTED])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    await waitFor(() => expect(calls.checks).toBe(1))

    await act(async () => { fireEvent.click(within(section()).getAllByRole('switch')[1]!) })
    await waitFor(() => expect(within(section()).getAllByRole('switch')[1]!.getAttribute('aria-checked')).toBe('true'))
    expect(calls.puts).toHaveLength(1)
    expect(calls.puts[0]!.url).toBe('/api/connections/cubbyhole/agents')
    expect(calls.puts[0]!.body).toEqual({ agentId: 'patch', on: true })
    expect(calls.puts[0]!.headers['X-Bakin-Operator']).toBe('declared')
  })

  it('a failed save puts the switch back and says why', async () => {
    const calls = serve([CONNECTED], { failPut: true })
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    await waitFor(() => expect(calls.checks).toBe(1))

    await act(async () => { fireEvent.click(within(section()).getAllByRole('switch')[1]!) })
    await waitFor(() => screen.getByText(/Cubbyhole was not changed for Patch: Operator declaration required/))
    expect(within(section()).getAllByRole('switch')[1]!.getAttribute('aria-checked')).toBe('false')
  })

  it('not answering: says Bakin opens the app, and that agents keep the tools last seen', async () => {
    serve([{ ...CONNECTED, state: 'not_answering', seenAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    expect(within(section()).getByText('Not answering')).toBeTruthy()
    expect(within(section()).getByText(/Nothing is answering at http:\/\/127\.0\.0\.1:47821\/mcp\. Bakin opens the app when an agent next needs it/)).toBeTruthy()
    expect(within(section()).getByText(/Agents keep the 39 tools last seen 2 hours ago\./)).toBeTruthy()
    expect(within(section()).getAllByRole('switch')).toHaveLength(2)
  })

  it('refused: quotes the app\'s own message', async () => {
    serve([{ ...CONNECTED, state: 'refused', message: 'Not signed in to Cubbyhole. Ask the person to sign in in the app.' }])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    expect(within(section()).getByText('Refused')).toBeTruthy()
    expect(within(section()).getByText('The app answered: “Not signed in to Cubbyhole. Ask the person to sign in in the app.”')).toBeTruthy()
    expect(within(section()).getByText(/their calls fail with this message until the app answers again/)).toBeTruthy()
  })

  it('nothing connected: says how an app connects', async () => {
    serve([])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    expect(within(section()).getByText('No apps connected')).toBeTruthy()
    expect(within(section()).getByText(/choose Connect beside Bakin/)).toBeTruthy()
    expect(within(section()).queryAllByRole('switch')).toEqual([])
  })

  it('a connection Bakin can\'t use shows its reason and no switches', async () => {
    serve([{ name: 'remote', state: 'unusable', message: 'Its address is not on this Mac.', toolCount: 0, leftOut: [], agents: [], skillNotes: [] }])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    expect(within(section()).getByText('Can\'t be used')).toBeTruthy()
    expect(within(section()).getByText('Its address is not on this Mac.')).toBeTruthy()
    expect(within(section()).queryAllByRole('switch')).toEqual([])
  })

  it('tools left out are counted, with the reasons on a control that takes keyboard focus', async () => {
    serve([{ ...CONNECTED, leftOut: [{ name: 'bad.name', reason: 'Its name has characters a model provider rejects.' }] }])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    const trigger = within(section()).getByRole('button', { name: '1 tool left out' })
    expect(trigger.tabIndex).not.toBe(-1)
    await act(async () => { trigger.focus(); fireEvent.focus(trigger) })
    await waitFor(() => screen.getByText('bad.name: Its name has characters a model provider rejects.'))
  })

  it('an edited or foreign skill copy is said on the row', async () => {
    serve([{ ...CONNECTED, skillNotes: [{ agentId: 'patch', reason: 'edited' }, { agentId: 'main', reason: 'not_placed_by_bakin' }] }])
    await actRender(() => render(<ConnectedAppsSection />))
    await settled()
    expect(within(section()).getByText(/Patch has an edited copy of this app's skill/)).toBeTruthy()
    expect(within(section()).getByText(/Basil already has a skill with this app's name/)).toBeTruthy()
  })

  it('loading shows a skeleton; a change event reloads without a page reload', async () => {
    let release: () => void = () => {}
    const calls = serve([CONNECTED], { hold: new Promise<void>((resolve) => { release = resolve }) })
    await actRender(() => render(<ConnectedAppsSection />))
    expect(screen.getByLabelText('Loading connected apps')).toBeTruthy()
    await act(async () => { release() })
    await settled()
    await waitFor(() => expect(calls.checks).toBe(1))

    const before = calls.gets
    await act(async () => { emitPluginEvent({ event: 'connections.changed' }) })
    await waitFor(() => expect(calls.gets).toBe(before + 1))
  })
})
