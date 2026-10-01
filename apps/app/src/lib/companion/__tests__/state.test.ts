import { getCompanionState } from '../state'
import { getDefaultGroup, getDefaultPart } from '../../defaults'
import { Group } from '../../../models/rundown/Group'
import { Part } from '../../../models/rundown/Part'
import { Rundown } from '../../../models/rundown/Rundown'
import * as RundownActions from '../../../electron/rundownActions'
import { prepareGroupPlayData } from '../../playout/preparedGroupPlayData'
import { findPartInGroup, updateGroupPlayingParts } from '../../util'

describe('getCompanionState', () => {
	test('Idle', () => {
		const rundown = getTestRundown()
		const state = getCompanionState([rundown], 1000)

		expect(state.rundowns).toHaveLength(1)
		expect(state.rundowns[0]).toMatchObject({ id: 'rundown0', name: 'Rundown 0' })
		expect(state.rundowns[0].groups).toHaveLength(1)

		const group = state.rundowns[0].groups[0]
		expect(group).toMatchObject({
			id: 'group0',
			name: 'Group 0',
			oneAtATime: true,
			disabled: false,
			locked: false,
			scheduled: false,
			scheduleActive: false,
		})
		expect(group.parts).toStrictEqual([
			{
				id: 'partA',
				name: 'Part A',
				label: 'Part A',
				duration: 1000,
				disabled: false,
				loop: false,
				locked: false,
			},
			{
				id: 'partB',
				name: 'Part B',
				label: 'Part B',
				duration: 2000,
				disabled: true,
				loop: false,
				locked: false,
			},
			{
				id: 'partC',
				name: 'Part C',
				label: 'Part C',
				duration: null,
				disabled: false,
				loop: false,
				locked: false,
			},
		])
		expect(group.playout).toStrictEqual({
			playing: false,
			paused: false,
			playheads: {},
			countdowns: {},
			scheduledToPlay: [],
			endTime: null,
			pausedTimeToEnd: null,
			// The first playable part is next:
			nextPartId: 'partA',
			prevPartId: null,
		})
	})
	test('Playing', () => {
		const rundown = getTestRundown()
		const group0 = rundown.groups[0]

		RundownActions.playPart(group0, getPart(group0, 'partA'), 1000)
		postProcessGroup(group0, 1000)

		const playout = getCompanionState([rundown], 1001).rundowns[0].groups[0].playout
		expect(playout).toMatchObject({
			playing: true,
			paused: false,
			endTime: 2000,
			pausedTimeToEnd: null,
			// partB is disabled, so it is skipped:
			nextPartId: 'partC',
			prevPartId: null,
		})
		expect(playout.playheads).toStrictEqual({
			partA: {
				startTime: 1000,
				endTime: 2000,
				duration: 1000,
				fromSchedule: false,
				endAction: 'stop',
			},
		})
	})
	test('Only changes when the playout changes', () => {
		const rundown = getTestRundown()
		const group0 = rundown.groups[0]

		RundownActions.playPart(group0, getPart(group0, 'partA'), 1000)
		postProcessGroup(group0, 1000)

		// While the part is playing, the state stays the same:
		const state1001 = JSON.stringify(getCompanionState([rundown], 1001))
		expect(JSON.stringify(getCompanionState([rundown], 1500))).toBe(state1001)
		expect(JSON.stringify(getCompanionState([rundown], 1999))).toBe(state1001)

		// When the part has ended, the state changes:
		const playoutLater = getCompanionState([rundown], 2001).rundowns[0].groups[0].playout
		expect(playoutLater).toMatchObject({
			playing: false,
			paused: false,
			playheads: {},
			endTime: null,
		})
	})
	test('Paused', () => {
		const rundown = getTestRundown()
		const group0 = rundown.groups[0]

		RundownActions.playPart(group0, getPart(group0, 'partA'), 1000)
		postProcessGroup(group0, 1000)
		RundownActions.pausePart(group0, getPart(group0, 'partA'), undefined, 1400)
		postProcessGroup(group0, 1400)

		const playout = getCompanionState([rundown], 1500).rundowns[0].groups[0].playout
		expect(playout).toMatchObject({
			playing: false,
			paused: true,
			endTime: null,
			pausedTimeToEnd: 600,
		})
		expect(playout.playheads['partA']).toMatchObject({
			endTime: null,
			duration: 1000,
			pausedAt: 400,
		})

		// A paused part doesn't progress:
		expect(JSON.stringify(getCompanionState([rundown], 9000))).toBe(
			JSON.stringify(getCompanionState([rundown], 1500))
		)
	})
	test('Disabled group has no next part', () => {
		const rundown = getTestRundown()
		rundown.groups[0].disabled = true

		const group = getCompanionState([rundown], 1000).rundowns[0].groups[0]
		expect(group.disabled).toBe(true)
		expect(group.playout.nextPartId).toBe(null)
	})
})

function getPart(group: Group, partId: string): Part {
	const part = findPartInGroup(group, partId)
	if (!part) throw new Error(`Part "${partId}" not found in group`)
	return part
}
function postProcessGroup(group: Group, now: number) {
	// Update Timeline:
	group.preparedPlayData = prepareGroupPlayData(group, now)
	updateGroupPlayingParts(group, now)
}
function getTestRundown(): Rundown {
	return {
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
						resolved: { duration: 1000, label: 'Part A' },
					},
					{
						...getDefaultPart(),
						id: 'partB',
						name: 'Part B',
						disabled: true,
						resolved: { duration: 2000, label: 'Part B' },
					},
					{
						...getDefaultPart(),
						id: 'partC',
						name: 'Part C',
						resolved: { duration: null, label: 'Part C' },
					},
				],
			},
		],
	}
}
