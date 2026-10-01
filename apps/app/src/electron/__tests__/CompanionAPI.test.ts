import EventEmitter from 'events'
import WebSocket from 'ws'
import { PartialDeep } from 'type-fest'
import deepExtend from 'deep-extend'
import { LoggerLike } from '@shared/api'
import { CompanionAPI } from '../CompanionAPI'
import { SessionHandler } from '../sessionHandler'
import * as RundownActions from '../rundownActions'
import { getDefaultGroup, getDefaultPart, getDefaultProject } from '../../lib/defaults'
import { prepareGroupPlayData } from '../../lib/playout/preparedGroupPlayData'
import { findGroup, findPartInGroup, updateGroupPlayingParts } from '../../lib/util'
import { COMPANION_API_PROTOCOL_VERSION, CompanionServerMessage } from '../../lib/companion/protocol'
import { COMPANION_BRIDGE_ID } from '../../models/project/Bridge'
import { Project } from '../../models/project/Project'
import { Group, PlayoutMode } from '../../models/rundown/Group'
import { Rundown } from '../../models/rundown/Rundown'

const PORT = 20000 + Math.floor(Math.random() * 20000)

describe('CompanionAPI', () => {
	let storage: MockStorage
	let session: SessionHandler
	let playout: MockPlayout
	let api: CompanionAPI
	const openClients: TestClient[] = []

	function setup(enabled: boolean) {
		storage = new MockStorage()
		if (enabled) storage.project.settings.companionApi = { enabled: true, port: PORT }
		session = new SessionHandler()
		playout = new MockPlayout(storage)
		api = new CompanionAPI(mockLog, '1.2.3', storage as any, session, playout as any)
	}
	async function connect(): Promise<TestClient> {
		const client = new TestClient()
		openClients.push(client)
		await client.opened
		return client
	}
	afterEach(async () => {
		for (const client of openClients.splice(0)) client.close()
		api.terminate()
		session.terminate()
		await sleep(50)
	})

	test('Is off unless enabled in the project', async () => {
		setup(false)
		await sleep(50)
		await expect(connect()).rejects.toThrow()

		// Enable it:
		storage.project.settings.companionApi = { enabled: true, port: PORT }
		storage.emit('project', storage.getProject())
		await sleep(50)
		const client = await connect()
		client.send({ type: 'hello', protocolVersion: COMPANION_API_PROTOCOL_VERSION })
		expect(await client.waitFor('welcome')).toMatchObject({ appVersion: '1.2.3' })

		// Disable it again:
		storage.project.settings.companionApi = { enabled: false, port: PORT }
		storage.emit('project', storage.getProject())
		await client.closed
		await expect(connect()).rejects.toThrow()
	})
	test('Hello, state and ping', async () => {
		setup(true)
		await sleep(50)
		const client = await connect()

		// Nothing is allowed before the hello:
		client.send({ type: 'ping', t: 1 })
		expect(await client.waitFor('error')).toMatchObject({ message: expect.stringMatching(/hello/) })

		client.send({ type: 'hello', protocolVersion: COMPANION_API_PROTOCOL_VERSION })
		expect(await client.waitFor('welcome')).toMatchObject({
			protocolVersion: COMPANION_API_PROTOCOL_VERSION,
			serverTime: expect.any(Number),
		})
		const state = await client.waitFor('state')
		expect(state.state.rundowns).toHaveLength(1)
		expect(state.state.rundowns[0].groups[0].parts.map((p) => p.id)).toStrictEqual(['partA', 'partB'])

		client.send({ type: 'ping', t: 1234 })
		expect(await client.waitFor('pong')).toMatchObject({ t: 1234, serverTime: expect.any(Number) })
	})
	test('Unsupported protocol version', async () => {
		setup(true)
		await sleep(50)
		const client = await connect()

		client.send({ type: 'hello', protocolVersion: 9999 })
		expect(await client.waitFor('error')).toMatchObject({ message: expect.stringMatching(/protocol version/) })
		await client.closed
	})
	test('Commands and state updates', async () => {
		setup(true)
		await sleep(50)
		const client = await connect()
		client.send({ type: 'hello', protocolVersion: COMPANION_API_PROTOCOL_VERSION })
		await client.waitFor('state')

		// Play a part:
		const group = { rundownId: 'rundown0', groupId: 'group0' }
		client.send({ type: 'command', id: 1, command: 'playPart', ...group, partId: 'partA' })
		expect(await client.waitFor('reply')).toStrictEqual({ type: 'reply', id: 1, ok: true })
		{
			const playout = (await client.waitFor('state')).state.rundowns[0].groups[0].playout
			expect(playout.playing).toBe(true)
			expect(Object.keys(playout.playheads)).toStrictEqual(['partA'])
			expect(playout.nextPartId).toBe('partB')
		}

		// The part is 400 ms long, a new state is sent when it ends by itself:
		{
			const playout = (await client.waitFor('state')).state.rundowns[0].groups[0].playout
			expect(playout.playing).toBe(false)
			expect(Object.keys(playout.playheads)).toStrictEqual([])
		}

		// Play/Stop toggles:
		client.send({ type: 'command', id: 2, command: 'playStopPart', ...group, partId: 'partB' })
		expect(await client.waitFor('reply')).toMatchObject({ id: 2, ok: true })
		expect((await client.waitFor('state')).state.rundowns[0].groups[0].playout.playing).toBe(true)
		client.send({ type: 'command', id: 3, command: 'playStopPart', ...group, partId: 'partB' })
		expect(await client.waitFor('reply')).toMatchObject({ id: 3, ok: true })
		expect((await client.waitFor('state')).state.rundowns[0].groups[0].playout.playing).toBe(false)

		client.send({ type: 'command', id: 4, command: 'playNext', ...group })
		expect(await client.waitFor('reply')).toMatchObject({ id: 4, ok: true })
		expect(playout.calls).toContain('playNext')

		// Errors are reported:
		client.send({ type: 'command', id: 5, command: 'playPart', ...group, partId: 'nope' })
		expect(await client.waitFor('reply')).toMatchObject({
			id: 5,
			ok: false,
			error: expect.stringMatching(/not found/),
		})
		client.send({ type: 'command', id: 6, command: 'playPart', ...group })
		expect(await client.waitFor('reply')).toMatchObject({
			id: 6,
			ok: false,
			error: expect.stringMatching(/partId/),
		})
		client.send({ type: 'command', id: 7, command: 'selfDestruct', ...group, partId: 'partA' })
		expect(await client.waitFor('reply')).toMatchObject({
			id: 7,
			ok: false,
			error: expect.stringMatching(/Unknown/),
		})
	})
	test('Enable and disable the schedule of a group', async () => {
		setup(true)
		await sleep(50)
		const client = await connect()
		client.send({ type: 'hello', protocolVersion: COMPANION_API_PROTOCOL_VERSION })
		expect((await client.waitFor('state')).state.rundowns[0].groups[0]).toMatchObject({
			scheduled: false,
			scheduleActive: false,
		})
		const group = { rundownId: 'rundown0', groupId: 'group0' }
		const storedGroup = storage.rundowns[0].groups[0]

		// Only groups in the Schedule playout mode have a schedule to enable:
		client.send({ type: 'command', id: 1, command: 'enableSchedule', ...group })
		expect(await client.waitFor('reply')).toMatchObject({
			id: 1,
			ok: false,
			error: expect.stringMatching(/Schedule playout mode/),
		})
		expect(storedGroup.schedule.activate).toBeFalsy()

		storedGroup.playoutMode = PlayoutMode.SCHEDULE
		storage.emit('rundown')
		expect((await client.waitFor('state')).state.rundowns[0].groups[0]).toMatchObject({
			scheduled: true,
			scheduleActive: false,
		})

		client.send({ type: 'command', id: 2, command: 'enableSchedule', ...group })
		expect(await client.waitFor('reply')).toStrictEqual({ type: 'reply', id: 2, ok: true })
		expect((await client.waitFor('state')).state.rundowns[0].groups[0].scheduleActive).toBe(true)

		client.send({ type: 'command', id: 3, command: 'toggleSchedule', ...group })
		expect(await client.waitFor('reply')).toMatchObject({ id: 3, ok: true })
		expect((await client.waitFor('state')).state.rundowns[0].groups[0].scheduleActive).toBe(false)

		client.send({ type: 'command', id: 4, command: 'toggleSchedule', ...group })
		expect(await client.waitFor('reply')).toMatchObject({ id: 4, ok: true })
		expect((await client.waitFor('state')).state.rundowns[0].groups[0].scheduleActive).toBe(true)

		client.send({ type: 'command', id: 5, command: 'disableSchedule', ...group })
		expect(await client.waitFor('reply')).toMatchObject({ id: 5, ok: true })
		expect((await client.waitFor('state')).state.rundowns[0].groups[0].scheduleActive).toBe(false)

		// A locked group is left alone:
		storedGroup.locked = true
		client.send({ type: 'command', id: 6, command: 'enableSchedule', ...group })
		expect(await client.waitFor('reply')).toMatchObject({
			id: 6,
			ok: false,
			error: expect.stringMatching(/locked/),
		})
		expect(storedGroup.schedule.activate).toBe(false)
	})
	test('Reports whether it is listening, and removes the virtual bridge of earlier versions', async () => {
		storage = new MockStorage()
		storage.project.settings.companionApi = { enabled: true, port: PORT }
		storage.project.bridges[COMPANION_BRIDGE_ID] = { id: COMPANION_BRIDGE_ID } as any
		session = new SessionHandler()
		playout = new MockPlayout(storage)
		api = new CompanionAPI(mockLog, '1.2.3', storage as any, session, playout as any)
		await sleep(50)

		expect(session.getBridgeStatus(COMPANION_BRIDGE_ID)).toMatchObject({ connected: true })
		expect(storage.project.bridges[COMPANION_BRIDGE_ID]).toBeUndefined()

		// Messages of the removed button panel are refused:
		const client = await connect()
		client.send({ type: 'hello', protocolVersion: COMPANION_API_PROTOCOL_VERSION })
		await client.waitFor('state')
		client.send({ type: 'key', key: 0, down: true })
		expect(await client.waitFor('error')).toMatchObject({ message: expect.stringMatching(/Unknown message type/) })

		storage.project.settings.companionApi = { enabled: false, port: PORT }
		storage.emit('project', storage.getProject())
		expect(session.getBridgeStatus(COMPANION_BRIDGE_ID)).toBeUndefined()
	})
})

const mockLog: LoggerLike = {
	error: () => null,
	warn: () => null,
	info: () => null,
	verbose: () => null,
	debug: () => null,
	silly: () => null,
} as any

class MockStorage extends EventEmitter {
	project: Project = { ...getDefaultProject(), id: 'project0' }
	rundowns: Rundown[] = [
		{
			id: 'rundown0',
			name: 'Rundown 0',
			groups: [
				{
					...getDefaultGroup(),
					id: 'group0',
					name: 'Group 0',
					parts: [
						{
							...getDefaultPart(),
							id: 'partA',
							name: 'Part A',
							resolved: { duration: 400, label: 'Part A' },
						},
						{
							...getDefaultPart(),
							id: 'partB',
							name: 'Part B',
							resolved: { duration: null, label: 'Part B' },
						},
					],
				},
			],
		},
	]
	getProject(): Project {
		return this.project
	}
	updateProject(project: Project): void {
		this.project = project
		this.emit('project', project)
	}
	getAllRundowns(): Rundown[] {
		return this.rundowns
	}
}
/** A minimal stand-in for the playout methods of the IPCServer */
class MockPlayout {
	calls: string[] = []
	constructor(private storage: MockStorage) {}

	getGroup(arg: { rundownId: string; groupId: string }) {
		const rundown = this.storage.rundowns.find((r) => r.id === arg.rundownId)
		if (!rundown) throw new Error(`Rundown "${arg.rundownId}" not found.`)
		const group = findGroup(rundown, arg.groupId)
		if (!group) throw new Error(`Group ${arg.groupId} not found.`)
		return { rundown, group }
	}
	getPart(arg: { rundownId: string; groupId: string; partId: string }) {
		const { rundown, group } = this.getGroup(arg)
		const part = findPartInGroup(group, arg.partId)
		if (!part) throw new Error(`Part ${arg.partId} not found.`)
		return { rundown, group, part }
	}
	async playPart(arg: { rundownId: string; groupId: string; partId: string }) {
		this.calls.push('playPart')
		const { group, part } = this.getPart(arg)
		const now = Date.now()
		RundownActions.playPart(group, part, now)
		group.preparedPlayData = prepareGroupPlayData(group, now)
		updateGroupPlayingParts(group, now)
		this.storage.emit('rundown')
	}
	async stopPart(arg: { rundownId: string; groupId: string; partId: string }) {
		this.calls.push('stopPart')
		const { group } = this.getGroup(arg)
		const now = Date.now()
		RundownActions.stopPart(group, arg.partId, now)
		group.preparedPlayData = prepareGroupPlayData(group, now)
		updateGroupPlayingParts(group, now)
		this.storage.emit('rundown')
	}
	async playNext() {
		this.calls.push('playNext')
	}
	async updateGroup(arg: { rundownId: string; groupId: string; group: PartialDeep<Group> }) {
		this.calls.push('updateGroup')
		const { group } = this.getGroup(arg)
		deepExtend(group, arg.group)
		this.storage.emit('rundown')
	}
}
class TestClient {
	private ws = new WebSocket(`ws://127.0.0.1:${PORT}`)
	private received: CompanionServerMessage[] = []
	private onReceived: (() => void) | null = null

	public opened: Promise<void>
	public closed: Promise<void>

	constructor() {
		this.opened = new Promise((resolve, reject) => {
			this.ws.once('open', resolve)
			this.ws.once('error', reject)
		})
		this.closed = new Promise((resolve) => {
			this.ws.once('close', () => resolve())
		})
		this.opened.catch(() => null)
		this.ws.on('message', (data) => {
			this.received.push(JSON.parse(String(data)))
			this.onReceived?.()
		})
	}
	send(msg: unknown) {
		this.ws.send(JSON.stringify(msg))
	}
	close() {
		this.ws.terminate()
	}
	/** Returns the next message of a certain type */
	async waitFor<T extends CompanionServerMessage['type']>(
		type: T
	): Promise<Extract<CompanionServerMessage, { type: T }>> {
		const startTime = Date.now()
		// eslint-disable-next-line no-constant-condition
		while (true) {
			const index = this.received.findIndex((msg) => msg.type === type)
			if (index !== -1) return this.received.splice(index, 1)[0] as any
			if (Date.now() - startTime > 3000) throw new Error(`Timeout when waiting for a "${type}" message`)

			await Promise.race([
				new Promise<void>((resolve) => {
					this.onReceived = resolve
				}),
				sleep(100),
			])
		}
	}
}
async function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}
