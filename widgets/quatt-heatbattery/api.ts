import Homey from 'homey/lib/Homey';
import Device from 'homey/lib/Device';
import {getAllElectricMode} from '../../lib/quatt/all-electric';

interface ApiRequest {
  homey: Homey;
  params: {
    deviceId?: string;
  };
}

interface HeatBatteryStatus {
  showerMinutes: number | null;
  topTemperature: number | null;
  middleTemperature: number | null;
  bottomTemperature: number | null;
  modeId: number | null;
  modeTitle: { en: string; nl: string } | null;
  charging: boolean;
  discharging: boolean;
  boost: boolean;
  antilegionella: boolean;
  /** The backup element for hot water in the HeatBattery: on or off, and its estimated power in W */
  element: boolean;
  elementPower: number | null;
  hasCharger: boolean;
  /** Power of the HeatCharger in W: compressor, backup heater for central heating and standby */
  chargerPower: number | null;
  pressure: number | null;
}

// getId() exists on Homey, but is not part of the SDK typings
type DeviceWithId = Device & { getId?: () => string };

function getHostname(device: Device): string {
  return String((device.getData() as { id: string }).id);
}

function getDevices(homey: Homey, driverId: string): DeviceWithId[] {
  try {
    return homey.drivers.getDriver(driverId).getDevices();
  } catch (error) {
    // The driver has not been initialized (yet)
    return [];
  }
}

function readNumber(device: Device | undefined, capability: string): number | null {
  const value: unknown = device?.hasCapability(capability) ? device.getCapabilityValue(capability) : null;
  return typeof value === 'number' ? value : null;
}

function readBoolean(device: Device | undefined, capability: string): boolean {
  return device?.hasCapability(capability) ? device.getCapabilityValue(capability) === true : false;
}

module.exports = {
  async getStatus({ homey, params }: ApiRequest): Promise<HeatBatteryStatus> {
    const batteries = getDevices(homey, 'quatt_heatbattery');
    const requestedId = params.deviceId ? decodeURIComponent(params.deviceId) : undefined;
    // Most users have one HeatBattery, so fall back to the first one
    const battery = batteries.find((device) => device.getId?.() === requestedId) ?? batteries[0];
    if (!battery) {
      throw new Error('No Quatt HeatBattery found');
    }

    // The HeatCharger of the same CiC, when it has been added
    const hostname = getHostname(battery);
    const charger = getDevices(homey, 'quatt_heatcharger').find((device) => getHostname(device) === hostname);

    const modeId = readNumber(battery, 'alle_mode_number');
    const mode = getAllElectricMode(modeId);

    return {
      showerMinutes: readNumber(battery, 'measure_heatbattery_shower_minutes'),
      topTemperature: readNumber(battery, 'measure_heatbattery_temperature_top'),
      middleTemperature: readNumber(battery, 'measure_heatbattery_temperature_middle'),
      bottomTemperature: readNumber(battery, 'measure_heatbattery_temperature_bottom'),
      modeId,
      modeTitle: mode ? mode.title : null,
      charging: readBoolean(battery, 'measure_heatbattery_charging'),
      discharging: readBoolean(battery, 'measure_heatbattery_discharging'),
      boost: readBoolean(battery, 'measure_heatbattery_boost'),
      antilegionella: readBoolean(battery, 'measure_heatbattery_antilegionella'),
      element: readBoolean(battery, 'measure_heatbattery_element'),
      elementPower: readNumber(battery, 'measure_power'),
      hasCharger: charger !== undefined,
      chargerPower: readNumber(charger, 'measure_power'),
      pressure: readNumber(charger, 'measure_heatcharger_pressure'),
    };
  },
};
