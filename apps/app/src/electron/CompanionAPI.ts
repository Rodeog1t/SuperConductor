import WebSocket from 'ws'
import { LoggerLike } from '@shared/api'
import { stringifyError } from '@shared/lib'
import { COMPANION_BRIDGE_ID } from '../models/project/Bridge'
import { Project } from '../models/project/Project'
import { PlayoutMode } from '../models/rundown/Group'
import { getGroupPlayData } from '../lib/playout/groupPlayData'
import { getCompanionState } from '../lib/companion/state'
import {
	CompanionClientMessage,
	CompanionMsgCommand,
	CompanionMsgHello,
	CompanionServerMessage,
	COMPANION_API_DEFAULT_PORT,
	COMPANION_API_PROTOCOL_VERSION,
} from '../lib/companion/protocol'
import { IPCServer } from './IPCServer'
import { SessionHandler } from './sessionHandler'
import { StorageHandler } from './storageHandler'

/** How often to check if the playout state has changed (parts starting/ending by themselves) */
const STATE_CHECK_INTERVAL = 200
/** How often to check that the clients are still there */
const HEARTBEAT_INTERVAL = 10 * 1000
/** How long to wait before trying to listen again, after a failure (like when the port is in use) */
const RETRY_LISTEN_INTERVAL = 5 * 1000

type CompanionAPIStorage = Pick<StorageHandler, 'getProject' | 'updateProject' | 'getAllRundowns' | 'on' | 'off'>
type CompanionAPISession = Pick<SessionHandler, 'updateBridgeStatus'>
type CompanionAPIPlayout = Pick<
	IPCServer,
	| 'getGroup'
	| 'getPart'
	| 'playPart'
	| 'stopPart'
	| 'pausePart'
	| 'playGroup'
	| 'stopGroup'
	| 'pauseGroup'
	| 'playNext'
	| 'playPrev'
	| 'updateGroup'
>

interface Client {
	ws: WebSocket
	/** Is set when the client has sent a valid hello */
	initialized: boolean
	/** Is set to false when a ping is sent and to true when the pong is received */
	isAlive: boolean
}

/**
 * The Companion API is a WebSocket server, used by the SuperConductor module for Bitfocus Companion.
 * See lib/companion/protocol.ts for a description of the protocol.
 */
export class CompanionAPI {
	private wss: WebSocket.Server | null = null
	/** The port we're listening (or trying to listen) on. null when disabled */
	private port: number | null = null
	private retryListenTimeout: NodeJS.Timeout | null = null

	private clients = new Set<Client>()
	private heartbeatInterval: NodeJS.Timeout | null = null

	private stateCheckInterval: NodeJS.Timeout | null = null
	private sendStateTimeout: NodeJS.Timeout | null = null
	/** The (stringified) state that was last sent to the clients */
	private sentState: string | null = null

	private terminated = false

	constructor(
		private log: LoggerLike,
		private appVersion: string,
		private storage: CompanionAPIStorage,
		private session: CompanionAPISession,
		private playout: CompanionAPIPlayout
	) {
		this.storage.on('project', this.onUpdatedProject)
		this.storage.on('rundown', this.triggerSendState)

		this.onUpdatedProject(this.storage.getProject())
	}

	terminate(): void {
		this.terminated = true
		this.storage.off('project', this.onUpdatedProject)
		this.storage.off('rundown', this.triggerSendState)
		this.stopListening()
	}

	private onUpdatedProject = (project: Project): void => {
		if (this.terminated) return

		const settings = project.settings.companionApi
		const port = settings?.enabled ? sanitizePort(settings.port) : null

		if (port !== this.port) {
			this.stopListening()
			this.port = port
			if (port !== null) this.startListening()
		}

		if (project.bridges[COMPANION_BRIDGE_ID]) {
			// Earlier versions stored the button panels of Companion in a virtual bridge, which is no longer used:
			delete project.bridges[COMPANION_BRIDGE_ID]
			this.storage.updateProject(project)
		}
	}
	private startListening() {
		const port = this.port
		if (port === null || this.wss || this.terminated) return

		const wss = new WebSocket.Server({ port })
		this.wss = wss

		this.updateBridgeStatus(false)

		wss.on('listening', () => {
			this.log.info(`Companion API listening on port ${port}`)
			this.updateBridgeStatus(true)
		})
		wss.on('error', (error) => {
			this.log.error(`Companion API: Error in WebSocket server (port ${port}): ${stringifyError(error)}`)

			// Most likely, the port is in use. Clean up and try again later:
			if (this.wss === wss) {
				this.closeServer()
				this.updateBridgeStatus(false)

				this.retryListenTimeout = setTimeout(() => {
					this.retryListenTimeout = null
					this.startListening()
				}, RETRY_LISTEN_INTERVAL)
			}
		})
		wss.on('connection', (ws) => {
			this.onConnection(ws)
		})

		this.heartbeatInterval = setInterval(() => {
			for (const client of this.clients) {
				if (!client.isAlive) {
					// No pong was received since last time, consider the connection dead.
					client.ws.terminate()
					continue
				}
				client.isAlive = false
				try {
					client.ws.ping()
				} catch (_e) {
					// The connection is probably closing, it'll be cleaned up on its close event.
				}
			}
		}, HEARTBEAT_INTERVAL)
	}
	private closeServer() {
		if (this.retryListenTimeout) {
			clearTimeout(this.retryListenTimeout)
			this.retryListenTimeout = null
		}
		if (this.heartbeatInterval) {
			clearInterval(this.heartbeatInterval)
			this.heartbeatInterval = null
		}
		for (const client of Array.from(this.clients)) {
			this.removeClient(client)
			client.ws.terminate()
		}
		if (this.wss) {
			const wss = this.wss
			this.wss = null
			wss.removeAllListeners()
			// A server that failed to listen emits an error when closed, which should not be thrown:
			wss.on('error', () => null)
			try {
				wss.close()
			} catch (_e) {
				// Ignore, the server might not have been listening.
			}
		}
		this.updateStateCheckInterval()
	}
	private stopListening() {
		if (this.port === null) return
		this.closeServer()
		this.port = null

		this.session.updateBridgeStatus(COMPANION_BRIDGE_ID, null)
	}
	/** Whether the API is listening is reported like the status of a bridge, so that it can be displayed in the GUI */
	private updateBridgeStatus(listening: boolean) {
		this.session.updateBridgeStatus(COMPANION_BRIDGE_ID, {
			connected: listening,
			devices: {},
			peripherals: {},
		})
	}

	private onConnection(ws: WebSocket) {
		const client: Client = {
			ws,
			initialized: false,
			isAlive: true,
		}
		this.clients.add(client)

		ws.on('pong', () => {
			client.isAlive = true
		})
		ws.on('message', (data) => {
			client.isAlive = true
			let msg: CompanionClientMessage
			try {
				msg = JSON.parse(String(data))
				if (typeof msg !== 'object' || msg === null) throw new Error('Not an object')
			} catch (_e) {
				this.send(client, { type: 'error', message: 'Unable to parse message, expected a JSON object' })
				return
			}
			try {
				this.onMessage(client, msg)
			} catch (e) {
				this.log.error(`Companion API: Error when handling message: ${stringifyError(e)}`)
				this.send(client, { type: 'error', message: stringifyError(e, true) })
			}
		})
		ws.on('close', () => {
			this.removeClient(client)
		})
		ws.on('error', (error) => {
			this.log.warn(`Companion API: Connection error: ${stringifyError(error, true)}`)
		})
	}
	private removeClient(client: Client) {
		if (!this.clients.delete(client)) return

		this.updateStateCheckInterval()
	}
	private onMessage(client: Client, msg: CompanionClientMessage) {
		if (msg.type === 'hello') {
			this.onHello(client, msg)
			return
		}
		if (!client.initialized) throw new Error('Expected the first message to be a "hello"')

		if (msg.type === 'ping') {
			this.send(client, { type: 'pong', t: msg.t, serverTime: Date.now() })
		} else if (msg.type === 'command') {
			this.onCommand(client, msg)
		} else {
			throw new Error(`Unknown message type "${(msg as any).type}"`)
		}
	}
	private onHello(client: Client, msg: CompanionMsgHello) {
		if (msg.protocolVersion !== COMPANION_API_PROTOCOL_VERSION) {
			this.send(client, {
				type: 'error',
				message: `Unsupported protocol version ${msg.protocolVersion}, this version of SuperConductor (${this.appVersion}) supports version ${COMPANION_API_PROTOCOL_VERSION}`,
			})
			client.ws.close()
			return
		}

		const now = Date.now()
		client.initialized = true
		this.send(client, {
			type: 'welcome',
			protocolVersion: COMPANION_API_PROTOCOL_VERSION,
			appVersion: this.appVersion,
			serverTime: now,
		})

		// Send the full state right away:
		const state = JSON.stringify(getCompanionState(this.storage.getAllRundowns(), now))
		const message = stringifyStateMessage(state, now)
		if (state !== this.sentState) {
			// The state has changed since it was last sent, so the other clients need it as well:
			this.sentState = state
			for (const otherClient of this.clients) {
				if (otherClient.initialized) this.sendRaw(otherClient, message)
			}
		} else {
			this.sendRaw(client, message)
		}
		this.updateStateCheckInterval()
	}
	private onCommand(client: Client, msg: CompanionMsgCommand) {
		this.executeCommand(msg)
			.then(() => {
				this.send(client, { type: 'reply', id: msg.id, ok: true })
			})
			.catch((e) => {
				this.send(client, { type: 'reply', id: msg.id, ok: false, error: stringifyError(e, true) })
			})
	}
	private async executeCommand(msg: CompanionMsgCommand): Promise<void> {
		const { rundownId, groupId, partId } = msg
		if (typeof rundownId !== 'string' || typeof groupId !== 'string') {
			throw new Error('rundownId and groupId are required')
		}
		const group = { rundownId, groupId }

		switch (msg.command) {
			case 'playGroup':
				return this.playout.playGroup(group)
			case 'stopGroup':
				return this.playout.stopGroup(group)
			case 'pauseGroup':
				return this.playout.pauseGroup(group)
			case 'playNext':
				return this.playout.playNext(group)
			case 'playPrev':
				return this.playout.playPrev(group)
			case 'playStopGroup': {
				const playData = getGroupPlayData(this.playout.getGroup(group).group.preparedPlayData)
				if (playData.anyPartIsPlaying && !playData.allPartsArePaused) return this.playout.stopGroup(group)
				else return this.playout.playGroup(group)
			}
			case 'enableSchedule':
				return this.setScheduleActive(group, true)
			case 'disableSchedule':
				return this.setScheduleActive(group, false)
			case 'toggleSchedule':
				return this.setScheduleActive(group, !this.playout.getGroup(group).group.schedule.activate)
		}

		if (typeof partId !== 'string') throw new Error(`partId is required for the command "${msg.command}"`)
		const part = { rundownId, groupId, partId }

		switch (msg.command) {
			case 'playPart':
				return this.playout.playPart(part)
			case 'stopPart':
				return this.playout.stopPart(part)
			case 'pausePart':
				return this.playout.pausePart(part)
			case 'playStopPart': {
				const playData = getGroupPlayData(this.playout.getPart(part).group.preparedPlayData)
				const playhead = playData.playheads[partId]
				// A paused part is resumed:
				if (playhead && playhead.partPauseTime === undefined) return this.playout.stopPart(part)
				else return this.playout.playPart(part)
			}
			default:
				throw new Error(`Unknown command "${msg.command}"`)
		}
	}
	/** Enables or disables the schedule of a group, like the "Schedule active" toggle in the GUI does */
	private async setScheduleActive(arg: { rundownId: string; groupId: string }, activate: boolean): Promise<void> {
		const { group } = this.playout.getGroup(arg)
		if (group.playoutMode !== PlayoutMode.SCHEDULE) {
			throw new Error(`The group "${group.name}" is not in the Schedule playout mode`)
		}
		// updateGroup() silently ignores locked groups:
		if (group.locked) throw new Error(`The group "${group.name}" is locked`)

		await this.playout.updateGroup({ ...arg, group: { schedule: { activate } } })
	}

	/** Send the state to the clients soon (if it has changed) */
	private triggerSendState = (): void => {
		if (this.sendStateTimeout || this.terminated) return
		this.sendStateTimeout = setTimeout(() => {
			this.sendStateTimeout = null
			this.sendStateIfChanged()
		}, 10)
	}
	private sendStateIfChanged() {
		if (!this.hasInitializedClients()) return

		const now = Date.now()
		const state = JSON.stringify(getCompanionState(this.storage.getAllRundowns(), now))
		if (state === this.sentState) return
		this.sentState = state

		const message = stringifyStateMessage(state, now)
		for (const client of this.clients) {
			if (client.initialized) this.sendRaw(client, message)
		}
	}
	private hasInitializedClients(): boolean {
		for (const client of this.clients) {
			if (client.initialized) return true
		}
		return false
	}
	/** The state is only checked for changes while there are clients interested in it */
	private updateStateCheckInterval() {
		const shouldRun = this.hasInitializedClients()
		if (shouldRun && !this.stateCheckInterval) {
			this.stateCheckInterval = setInterval(() => {
				try {
					this.sendStateIfChanged()
				} catch (e) {
					this.log.error(`Companion API: Error when sending state: ${stringifyError(e)}`)
				}
			}, STATE_CHECK_INTERVAL)
		} else if (!shouldRun && this.stateCheckInterval) {
			clearInterval(this.stateCheckInterval)
			this.stateCheckInterval = null
			this.sentState = null
		}
	}
	private send(client: Client, msg: CompanionServerMessage) {
		this.sendRaw(client, JSON.stringify(msg))
	}
	private sendRaw(client: Client, message: string) {
		if (client.ws.readyState !== WebSocket.OPEN) return
		client.ws.send(message, (error) => {
			if (error) this.log.warn(`Companion API: Error when sending: ${stringifyError(error, true)}`)
		})
	}
}

function stringifyStateMessage(stringifiedState: string, serverTime: number): string {
	// The state is already stringified, avoid doing it twice:
	return `{"type":"state","serverTime":${serverTime},"state":${stringifiedState}}`
}
function sanitizePort(port: unknown): number {
	if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536) return port
	return COMPANION_API_DEFAULT_PORT
}
