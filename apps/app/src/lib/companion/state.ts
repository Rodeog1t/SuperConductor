import { Group, PlayoutMode } from '../../models/rundown/Group'
import { Rundown } from '../../models/rundown/Rundown'
import { getGroupPlayData } from '../playout/groupPlayData'
import { getNextPartIndex, getPrevPartIndex } from '../util'
import { CompanionGroup, CompanionGroupPlayout, CompanionPlayhead, CompanionState } from './protocol'

/**
 * Returns the state which is sent to Companion.
 * The state is designed to only change when something actually changes in the rundowns or in the playout
 * (ie, it contains timestamps instead of durations that would change continuously).
 */
export function getCompanionState(rundowns: Rundown[], now: number): CompanionState {
	return {
		rundowns: rundowns.map((rundown) => ({
			id: rundown.id,
			name: rundown.name,
			groups: rundown.groups.map((group) => getCompanionGroup(group, now)),
		})),
	}
}
function getCompanionGroup(group: Group, now: number): CompanionGroup {
	return {
		id: group.id,
		name: group.name,
		transparent: group.transparent,
		oneAtATime: group.oneAtATime,
		autoPlay: group.autoPlay,
		loop: group.loop,
		disabled: !!group.disabled,
		locked: !!group.locked,
		scheduled: group.playoutMode === PlayoutMode.SCHEDULE,
		scheduleActive: !!group.schedule.activate,

		parts: group.parts.map((part) => ({
			id: part.id,
			name: part.name,
			label: part.resolved.label,
			duration: part.resolved.duration,
			disabled: !!part.disabled,
			loop: !!part.loop,
			locked: !!part.locked,
		})),
		playout: getCompanionGroupPlayout(group, now),
	}
}
export function getCompanionGroupPlayout(group: Group, now: number): CompanionGroupPlayout {
	const playout: CompanionGroupPlayout = {
		playing: false,
		paused: false,
		playheads: {},
		countdowns: {},
		scheduledToPlay: [],
		endTime: null,
		pausedTimeToEnd: null,
		nextPartId: null,
		prevPartId: null,
	}

	let playData: ReturnType<typeof getGroupPlayData>
	try {
		playData = getGroupPlayData(group.preparedPlayData, now)
	} catch (_e) {
		// The prepared data is in a state we can't make sense of, treat it as not playing.
		return playout
	}

	playout.playing = playData.anyPartIsPlaying && !playData.allPartsArePaused
	playout.paused = playData.anyPartIsPlaying && playData.allPartsArePaused

	for (const [partId, playhead] of Object.entries(playData.playheads)) {
		const isPaused = playhead.partPauseTime !== undefined
		const companionPlayhead: CompanionPlayhead = {
			startTime: playhead.partStartTime,
			endTime: isPaused ? null : playhead.partEndTime,
			duration: playhead.partDuration,
			fromSchedule: playhead.fromSchedule,
		}
		// When paused, the playheadTime doesn't advance, so it is safe to put in the state:
		if (isPaused) companionPlayhead.pausedAt = playhead.playheadTime
		if (playhead.endAction) companionPlayhead.endAction = playhead.endAction

		playout.playheads[partId] = companionPlayhead
	}
	for (const [partId, countdowns] of Object.entries(playData.countdowns)) {
		playout.countdowns[partId] = countdowns.map((countdown) => countdown.timestamp).sort((a, b) => a - b)
	}
	playout.scheduledToPlay = playData.groupScheduledToPlay.map((scheduled) => scheduled.timestamp)

	if (playData.sectionEndTime !== null) {
		playout.endTime = playData.sectionEndTime
	} else if (playout.paused) {
		playout.pausedTimeToEnd = playData.sectionTimeToEnd
	}

	if (group.oneAtATime && !group.disabled) {
		// Use the same logic as the "Play next" and "Play previous" actions do:
		const groupWithCurrentPlayout = {
			...group,
			playout: {
				playingParts: Object.fromEntries(
					Object.entries(playData.playheads).map(([partId, playhead]) => [
						partId,
						{
							startTime: playhead.partStartTime,
							pauseTime: playhead.partPauseTime,
							stopTime: undefined,
							fromSchedule: playhead.fromSchedule,
						},
					])
				),
			},
		}
		playout.nextPartId = group.parts[getNextPartIndex(groupWithCurrentPlayout)]?.id ?? null
		playout.prevPartId = group.parts[getPrevPartIndex(groupWithCurrentPlayout)]?.id ?? null
	}

	return playout
}
