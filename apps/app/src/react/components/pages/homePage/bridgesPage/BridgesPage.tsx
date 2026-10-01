import React, { useCallback, useContext, useMemo, useState } from 'react'
import { COMPANION_BRIDGE_ID, INTERNAL_BRIDGE_ID } from '../../../../../models/project/Bridge'
import { CompanionApiSettings, Project } from '../../../../../models/project/Project'
import { COMPANION_API_DEFAULT_PORT } from '../../../../../lib/companion/protocol'
import { ErrorHandlerContext } from '../../../../contexts/ErrorHandler'
import { IPCServerContext } from '../../../../contexts/IPCServer'
import { store } from '../../../../mobx/store'
import { observer } from 'mobx-react-lite'
import { RoundedSection } from '../roundedSection/RoundedSection'
import { TextBtn } from '../../../inputs/textBtn/TextBtn'
import { ScList } from '../scList/ScList'
import { BridgeItemHeader } from '../bridgeItem/BridgeItemHeader'
import { BridgeItemContent } from '../bridgeItem/BridgeItemContent'
import { ProjectPageLayout } from '../projectPageLayout/ProjectPageLayout'
import { NewBridgeDialog } from './NewBridgeDialog'
import { IntInput } from '../../../inputs/IntInput'

import Toggle from 'react-toggle'
import 'react-toggle/style.css'

export const BridgesPage: React.FC<{ project: Project }> = observer(function BridgesPage({ project }) {
	const ipcServer = useContext(IPCServerContext)
	const { handleError } = useContext(ErrorHandlerContext)

	const [isNewBridgeDialogOpen, setNewBridgeDialogOpen] = useState(false)

	const bridgeStatuses = store.appStore.bridgeStatuses

	const internalBridge = useMemo(() => {
		return project.bridges[INTERNAL_BRIDGE_ID]
	}, [project.bridges])

	const incomingBridges = useMemo(() => {
		return Object.values(project.bridges).filter((bridge) => {
			return !bridge.outgoing && bridge.id !== INTERNAL_BRIDGE_ID
		})
	}, [project.bridges])

	const outgoingBridges = useMemo(() => {
		return Object.values(project.bridges).filter((bridge) => {
			return bridge.outgoing && bridge.id !== INTERNAL_BRIDGE_ID
		})
	}, [project.bridges])

	const toggleInternalBridge = useCallback(() => {
		project.settings.enableInternalBridge = !project.settings.enableInternalBridge
		ipcServer.updateProject({ id: project.id, project }).catch(handleError)
	}, [handleError, ipcServer, project])

	const companionApiEnabled = project.settings.companionApi?.enabled ?? false
	const companionApiPort = project.settings.companionApi?.port ?? COMPANION_API_DEFAULT_PORT
	const updateCompanionApi = useCallback(
		(update: Partial<CompanionApiSettings>) => {
			project.settings.companionApi = {
				enabled: companionApiEnabled,
				port: companionApiPort,
				...update,
			}
			ipcServer.updateProject({ id: project.id, project }).catch(handleError)
		},
		[companionApiEnabled, companionApiPort, handleError, ipcServer, project]
	)
	const companionApiIsListening = bridgeStatuses[COMPANION_BRIDGE_ID]?.connected ?? false

	const thereIsOnlyOneBridge = (internalBridge ? 1 : 0) + incomingBridges.length + outgoingBridges.length === 1

	return (
		<ProjectPageLayout
			title="Bridges"
			help="Bridges are helper applications that communicate with the SuperConductor. The role of the bridge is to communicate with devices such as CasparCG, Atem, OBS, vMix, etc. SuperConductor sends all the timeline objects and settings to the bridge which then transmits information to different devices. SuperConductor can work with remote bridges using WebSocket protocol or with it's own built-in internal bridge which runs locally."
		>
			<NewBridgeDialog open={isNewBridgeDialogOpen} onClose={() => setNewBridgeDialogOpen(false)} />
			<RoundedSection
				title="Internal Bridge"
				help="This bridge runs internally (locally) by SuperConductor application."
				controls={
					<div className="sc-switch">
						<Toggle
							defaultChecked={project.settings.enableInternalBridge}
							onChange={toggleInternalBridge}
						/>
					</div>
				}
			>
				{internalBridge && project.settings.enableInternalBridge && bridgeStatuses[INTERNAL_BRIDGE_ID] ? (
					<ScList
						list={[
							{
								id: 'internalBridge',
								header: (
									<BridgeItemHeader
										id="internalBridge"
										bridge={internalBridge}
										bridgeStatus={bridgeStatuses[INTERNAL_BRIDGE_ID]}
									/>
								),
								content: (
									<BridgeItemContent
										id="internalBridge"
										bridge={internalBridge}
										bridgeStatus={bridgeStatuses[INTERNAL_BRIDGE_ID]}
										isInternal
									/>
								),
							},
						]}
						openByDefault={thereIsOnlyOneBridge ? ['internalBridge'] : undefined}
					/>
				) : (
					<div className="central">Internal bridge is off.</div>
				)}
			</RoundedSection>

			<RoundedSection
				title="Companion"
				help="Allows Bitfocus Companion to control SuperConductor, using the SuperConductor module for Companion. The buttons are defined in Companion, using the actions, feedbacks, variables and presets of the module. Note: Anyone on the network can control the playout while this is on."
				controls={
					<div className="sc-switch">
						<Toggle
							checked={companionApiEnabled}
							onChange={() => updateCompanionApi({ enabled: !companionApiEnabled })}
						/>
					</div>
				}
			>
				{companionApiEnabled ? (
					<div className="central">
						<IntInput
							label="Port"
							currentValue={companionApiPort}
							onChange={(port) => updateCompanionApi({ port })}
							allowUndefined={false}
							caps={[1, 65535]}
						/>
						<div>
							{companionApiIsListening
								? `Listening on port ${companionApiPort}.`
								: `Not listening, is port ${companionApiPort} used by something else?`}
						</div>
					</div>
				) : (
					<div className="central">The Companion API is off.</div>
				)}
			</RoundedSection>

			<RoundedSection title="Incoming Bridges">
				<ScList
					list={incomingBridges.map((bridge) => {
						return {
							id: bridge.id,
							header: (
								<BridgeItemHeader
									id={bridge.id}
									bridge={bridge}
									bridgeStatus={bridgeStatuses[bridge.id]}
								/>
							),
							content: (
								<BridgeItemContent
									id={bridge.id}
									bridge={bridge}
									bridgeStatus={bridgeStatuses[bridge.id]}
								/>
							),
						}
					})}
				/>
				{incomingBridges.length === 0 && <div className="central">There are no incoming bridges.</div>}{' '}
			</RoundedSection>

			<RoundedSection
				title="Outgoing Bridges"
				help="A list of remote bridges that SuperConductor will connect to using WebSocket."
				controls={<TextBtn label="Add" onClick={() => setNewBridgeDialogOpen(true)} />}
			>
				<ScList
					list={outgoingBridges.map((bridge) => {
						return {
							id: bridge.id,
							header: (
								<BridgeItemHeader
									id={bridge.id}
									bridge={bridge}
									bridgeStatus={bridgeStatuses[bridge.id]}
								/>
							),
							content: (
								<BridgeItemContent
									id={bridge.id}
									bridge={bridge}
									bridgeStatus={bridgeStatuses[bridge.id]}
								/>
							),
						}
					})}
				/>

				{outgoingBridges.filter((bridge) => bridgeStatuses[bridge.id]).length === 0 && (
					<div className="central">There are no outgoing bridges.</div>
				)}
			</RoundedSection>
		</ProjectPageLayout>
	)
})
