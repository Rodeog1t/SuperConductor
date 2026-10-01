import { KnownPeripheral, PeripheralSettingsAny } from '@shared/api'
import { DeviceOptionsAny } from 'timeline-state-resolver-types'
import { PeripheralArea } from './Peripheral'

export interface Bridge {
	id: string
	name: string

	outgoing: boolean

	url: string

	settings: {
		devices: {
			[deviceId: string]: DeviceOptionsAny
		}
		peripherals: {
			[peripheralId: string]: PeripheralSettingsAny
		}
		autoConnectToAllPeripherals: boolean
	}

	clientSidePeripheralSettings: {
		[peripheralId: string]: BridgePeripheralSettings
	}
}

export interface BridgeStatus {
	connected: boolean

	devices: {
		[deviceId: string]: BridgeDevice
	}

	peripherals: {
		[peripheralId: string]: BridgePeripheral
	}
}

export interface BridgeDevice {
	connectionId: number
	ok: boolean
	message: string
}

export type BridgePeripheral = KnownPeripheral

export interface BridgePeripheralSettings {
	// overrideName?: string

	areas: {
		[areaId: string]: PeripheralArea
	}
}

export const INTERNAL_BRIDGE_ID = '__INTERNAL__'
/**
 * Id under which the status of the Companion API is reported.
 * It is not a real bridge (it has no devices or peripherals),
 * it only exists so that the GUI can tell whether the API is listening.
 */
export const COMPANION_BRIDGE_ID = '__COMPANION__'
